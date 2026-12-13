//go:build js && wasm

package main

import (
	"bytes"
	"encoding/binary"
	"math"
	"reflect"
	"strings"
	"sync"

	pb "google.golang.org/protobuf/encoding/protowire"
)

// The numeric tags and field numbers are defined in rpc.proto. Decode directly
// into the bridge's wire values rather than allocating another graph of messages.
const frameVersion = 1
const maxFrameDepth = 512

var wireTags = [...]string{"", "record", "list", "undefined", "null", "boolean", "number", "string", "string16", "bigint", "symbol", "native", "graph", "node", "array", "object", "map", "set", "date", "regexp", "error", "buffer", "view", "link", "ref", "rawjson", "function", "loopError"}
var errFrame = wireError("invalid MoeJS protobuf frame")

type protoReader struct {
	data []byte
	err  error
}

func (r *protoReader) advance(n int) {
	if n < 0 {
		r.err = errFrame
		r.data = nil
		return
	}
	r.data = r.data[n:]
}
func (r *protoReader) varint() uint64 {
	v, n := pb.ConsumeVarint(r.data)
	r.advance(n)
	return v
}
func (r *protoReader) bytes() []byte {
	v, n := pb.ConsumeBytes(r.data)
	r.advance(n)
	return v[:len(v):len(v)]
}
func (r *protoReader) skip(tag uint64) {
	num, typ := pb.DecodeTag(tag)
	if !num.IsValid() {
		r.advance(-1)
		return
	}
	r.advance(pb.ConsumeFieldValue(num, typ, r.data))
}

func parseRequest(data []byte) (*request, error) {
	r := protoReader{data: data}
	req := &request{}
	var version, kind uint64
	fields := make(map[string]any)
	for len(r.data) != 0 {
		switch field := r.varint(); field {
		case 8:
			version = r.varint()
		case 16:
			kind = r.varint()
		case 24:
			req.ID = int(pb.DecodeZigZag(r.varint()))
		case 34:
			req.Op = string(r.bytes())
		case 42:
			key, value, err := parseValue(r.bytes(), 0, len(data))
			if err != nil {
				return req, err
			}
			fields[key] = value
		default:
			r.skip(field)
		}
	}
	if r.err != nil || version != frameVersion || kind != 1 || req.Op == "" {
		return req, errFrame
	}
	if req.Op == "moduleResult" {
		req.reply = new(moduleReply)
		// Even an invalid module must reach its waiter, regardless of field order.
		if !assign(reflect.ValueOf(&req.reply.ID).Elem(), fields["id"]) {
			return req, errFrame
		}
		delete(fields, "id")
		req.reply.failure = assignFields(reflect.ValueOf(req.reply).Elem(), fields)
	} else {
		req.payloadErr = assignFields(reflect.ValueOf(&req.p).Elem(), fields)
	}
	return req, nil
}

func parseValue(data []byte, depth, frameSize int) (string, any, error) {
	if depth > maxFrameDepth {
		return "", nil, errFrame
	}
	r := protoReader{data: data}
	var w wireValue
	var tag uint64
	var key string
	var items []any
	var members map[string]any
	for len(r.data) != 0 {
		switch field := r.varint(); field {
		case 8:
			tag = r.varint()
		case 17:
			bits, n := pb.ConsumeFixed64(r.data)
			r.advance(n)
			w.V = math.Float64frombits(bits)
		case 26:
			w.V = string(r.bytes())
		case 32:
			w.V = r.varint() != 0
		case 42:
			w.V = r.bytes()
		case 50, 58, 130, 146:
			name, child, err := parseValue(r.bytes(), depth+1, frameSize)
			if err != nil {
				return "", nil, err
			}
			switch field {
			case 50:
				w.V = child
			case 58:
				if items == nil {
					items = make([]any, 0, 2)
				}
				if name != "" {
					child = []any{name, child}
				}
				items = append(items, child)
			case 130:
				root, ok := child.(wireValue)
				if !ok {
					return "", nil, errFrame
				}
				w.Root = &root
			case 146:
				if members == nil {
					members = make(map[string]any)
				}
				members[name] = child
			}
		case 64:
			w.ID = int(pb.DecodeZigZag(r.varint()))
		case 74:
			w.Kind = string(r.bytes())
		case 82:
			w.Name = string(r.bytes())
		case 88:
			w.Offset = int(r.varint())
		case 96:
			w.Length = int(r.varint())
		case 104:
			w.Async = ref(r.varint() != 0)
		case 112:
			w.Temporary = r.varint() != 0
		case 120:
			w.Raw = r.varint() != 0
		case 138:
			key = string(r.bytes())
		default:
			r.skip(field)
		}
	}
	if r.err != nil || tag >= uint64(len(wireTags)) {
		return "", nil, errFrame
	}
	switch tag {
	case 0:
		return key, w.V, nil
	case 1:
		return key, members, nil
	case 2:
		return key, items, nil
	}
	w.T = wireTags[tag]
	switch w.T {
	case "graph", "array", "object", "map", "set", "regexp", "error":
		w.V = items
	case "function":
		if w.ID > 0 {
			w.V = bindCallback(w.ID)
		}
	case "string16":
		b, ok := w.V.([]byte)
		if !ok || len(b)%2 != 0 {
			return "", nil, errFrame
		}
		units := make([]uint16, len(b)/2)
		for i := range units {
			units[i] = binary.LittleEndian.Uint16(b[i*2:])
		}
		w.V = units
	case "buffer":
		b, ok := w.V.([]byte)
		if !ok {
			return "", nil, errFrame
		}
		// NewArrayBuffer takes ownership. Keep a large binary argument in place,
		// but do not let a small buffer retain the entire frame. Shared buffers
		// are already copied into guest storage during construction.
		if len(b) <= frameSize/2 && w.Kind != "SharedArrayBuffer" {
			w.V = bytes.Clone(b)
		}
	}
	return key, w, nil
}

// Resolve the API's named metadata fields once per struct. WireValue trees
// have already been decoded above and never pass through reflective traversal.
var fieldCache sync.Map

func structFields(t reflect.Type) map[string][]int {
	if fields, ok := fieldCache.Load(t); ok {
		return fields.(map[string][]int)
	}
	fields := make(map[string][]int)
	for _, f := range reflect.VisibleFields(t) {
		if !f.IsExported() || f.Anonymous {
			continue
		}
		name, _, _ := strings.Cut(f.Tag.Get("json"), ",")
		if name == "-" {
			continue
		}
		if name == "" {
			name = f.Name
		}
		fields[name] = f.Index
	}
	fieldCache.Store(t, fields)
	return fields
}
func assignFields(dst reflect.Value, fields map[string]any) error {
	paths := structFields(dst.Type())
	for key, value := range fields {
		if path, ok := paths[key]; ok && !assign(dst.FieldByIndex(path), value) {
			return wireError("invalid request field " + key)
		}
	}
	return nil
}
func assign(dst reflect.Value, value any) bool {
	if value == nil {
		return true
	}
	if dst.Kind() == reflect.Pointer {
		dst.Set(reflect.New(dst.Type().Elem()))
		return assign(dst.Elem(), value)
	}
	if dst.Type() == reflect.TypeOf(value) || dst.Type() == reflect.TypeFor[any]() {
		dst.Set(reflect.ValueOf(value))
		return true
	}
	switch dst.Kind() {
	case reflect.Int, reflect.Int64:
		n, ok := value.(float64)
		if !ok || n != math.Trunc(n) || n < math.MinInt64 || n >= math.MaxInt64 || dst.OverflowInt(int64(n)) {
			return false
		}
		dst.SetInt(int64(n))
	case reflect.Slice:
		items, ok := value.([]any)
		if !ok {
			return false
		}
		dst.Set(reflect.MakeSlice(dst.Type(), len(items), len(items)))
		for i, item := range items {
			if !assign(dst.Index(i), item) {
				return false
			}
		}
	case reflect.Map:
		fields, ok := value.(map[string]any)
		if !ok {
			return false
		}
		dst.Set(reflect.MakeMapWithSize(dst.Type(), len(fields)))
		for key, v := range fields {
			item := reflect.New(dst.Type().Elem()).Elem()
			if !assign(item, v) {
				return false
			}
			dst.SetMapIndex(reflect.ValueOf(key), item)
		}
	case reflect.Struct:
		fields, ok := value.(map[string]any)
		return ok && dst.Type() != reflect.TypeFor[wireValue]() && assignFields(dst, fields) == nil
	default:
		return false
	}
	return true
}
