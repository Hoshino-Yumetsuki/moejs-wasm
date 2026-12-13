//go:build js && wasm

package main

import (
	"encoding/binary"
	"math"
	"reflect"
	"strings"
	"syscall/js"

	pb "google.golang.org/protobuf/encoding/protowire"
)

const (
	responseFrame = 2
	hostCallFrame = 3
	eventFrame    = 4
	moduleFrame   = 5
	frameField    = 42  // Frame.fields
	itemField     = 58  // Value.items
	memberField   = 146 // Value.members
)

var tagIDs = func() map[string]byte {
	ids := make(map[string]byte, len(wireTags))
	for id, name := range wireTags {
		ids[name] = byte(id)
	}
	return ids
}()

func newFrame(kind byte, id int) []byte {
	buf := append(make([]byte, 0, 128), 8, frameVersion, 16, kind)
	if id != 0 {
		buf = pb.AppendVarint(append(buf, 24), pb.EncodeZigZag(int64(id)))
	}
	return buf
}

func sendFrame(frame []byte) {
	out := uint8Array.New(len(frame))
	js.CopyBytesToJS(out, frame)
	host.message.Invoke(out)
}

// Reserve one byte for each nested length. Most graph entries fit without
// moving any bytes. Large embedded messages widen the prefix when closed.
func finishValue(buf []byte, pos int) []byte {
	size := uint64(len(buf) - pos - 1)
	if size < 128 {
		buf[pos] = byte(size)
		return buf
	}
	n := pb.SizeVarint(size)
	buf = append(buf, make([]byte, n-1)...)
	copy(buf[pos+n:], buf[pos+1:])
	pb.AppendVarint(buf[:pos], size)
	return buf
}

// The ordinary graph response is consumed exactly once. Prepending its short
// header avoids copying and shifting all its nodes (and binary data) again.
const graphHeadroom = 64

func appendResult(buf []byte, value any) []byte {
	if w, ok := value.(wireValue); ok && w.T == "graph" {
		if nodes, ok := w.V.(graphFields); ok {
			w.V = nodes[:graphHeadroom] // Write only the root; items are already in nodes.
			header := w.appendProto(pb.AppendString(pb.AppendVarint(nil, 138), "value"))
			buf = pb.AppendVarint(append(buf, frameField), uint64(len(header)+len(nodes)-graphHeadroom))
			buf = append(buf, header...)
			start := graphHeadroom - len(buf)
			if start < 0 {
				return append(buf, nodes[graphHeadroom:]...)
			}
			copy(nodes[start:], buf)
			return nodes[start:]
		}
	}
	return appendValue(buf, frameField, "value", value)
}

func appendValue(buf []byte, field uint64, key string, value any) []byte {
	buf = pb.AppendVarint(buf, field)
	pos := len(buf)
	buf = append(buf, 0)
	if key != "" {
		buf = pb.AppendString(pb.AppendVarint(buf, 138), key)
	}
	switch x := value.(type) {
	case wireValue:
		buf = x.appendProto(buf)
	case *wireValue:
		if x != nil {
			buf = x.appendProto(buf)
		}
	case []wireValue, []any, [2]wireValue, []string, []int, wireEntry:
		buf = appendItems(append(buf, 8, 2), x)
	case map[string]any:
		if x != nil {
			buf = append(buf, 8, 1)
			for name, item := range x {
				buf = appendValue(buf, memberField, name, item)
			}
		}
	default:
		buf = appendData(buf, x)
	}
	return finishValue(buf, pos)
}

// Pre-encoded repeated Value.items keep each breadth-first graph node live
// only until its properties have been read, including snapshots of buffers.
type graphFields []byte

func appendItems(buf []byte, value any) []byte {
	switch items := value.(type) {
	case graphFields:
		return append(buf, items[graphHeadroom:]...)
	case []wireValue:
		for i := range items {
			buf = appendValue(buf, itemField, "", &items[i])
		}
	case []wireEntry:
		for i := range items {
			entry := &items[i]
			if name, ok := entry.Key.(string); ok && name != "" {
				buf = appendValue(buf, itemField, name, &entry.Value)
			} else {
				buf = appendValue(buf, itemField, "", *entry)
			}
		}
	case wireEntry:
		buf = appendValue(buf, itemField, "", items.Key)
		buf = appendValue(buf, itemField, "", items.Value)
	case [2]wireValue:
		buf = appendValue(buf, itemField, "", items[0])
		buf = appendValue(buf, itemField, "", items[1])
	case []any:
		for _, item := range items {
			buf = appendValue(buf, itemField, "", item)
		}
	case []string:
		for _, item := range items {
			buf = appendValue(buf, itemField, "", item)
		}
	case []int:
		for _, item := range items {
			buf = appendValue(buf, itemField, "", item)
		}
	default:
		panic("unexpected protobuf list type")
	}
	return buf
}

func appendData(buf []byte, value any) []byte {
	switch x := value.(type) {
	case nil:
		return buf
	case bool:
		return append(buf, 32, byte(pb.EncodeBool(x)))
	case string:
		return pb.AppendString(append(buf, 26), x)
	case []byte:
		return pb.AppendBytes(append(buf, 42), x)
	case []uint16:
		buf = pb.AppendVarint(append(buf, 42), uint64(len(x))*2)
		for _, u := range x {
			buf = binary.LittleEndian.AppendUint16(buf, u)
		}
		return buf
	case float64:
		return pb.AppendFixed64(append(buf, 17), math.Float64bits(x))
	case int:
		return pb.AppendFixed64(append(buf, 17), math.Float64bits(float64(x)))
	case wireValue:
		return appendValue(buf, 50, "", x)
	}
	// Only auxiliary records (stats, errors, referrers) use reflection.
	v := reflect.ValueOf(value)
	if v.Kind() == reflect.Pointer {
		if v.IsNil() {
			return buf
		}
		return appendData(buf, v.Elem().Interface())
	}
	switch v.Kind() {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return pb.AppendFixed64(append(buf, 17), math.Float64bits(float64(v.Int())))
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return pb.AppendFixed64(append(buf, 17), math.Float64bits(float64(v.Uint())))
	}
	if v.Kind() != reflect.Struct {
		panic("unexpected protobuf data: " + v.Type().String())
	}
	buf = append(buf, 8, 1)
	for i := range v.NumField() {
		field := v.Type().Field(i)
		name, options, _ := strings.Cut(field.Tag.Get("json"), ",")
		if !field.IsExported() || name == "-" || (options == "omitempty" && v.Field(i).IsZero()) {
			continue
		}
		if name == "" {
			name = field.Name
		}
		buf = appendValue(buf, memberField, name, v.Field(i).Interface())
	}
	return buf
}

func (w *wireValue) appendProto(buf []byte) []byte {
	tag := tagIDs[w.T]
	if tag < 3 {
		panic("unknown protobuf wire tag: " + w.T)
	}
	buf = append(buf, 8, tag)
	if w.ID != 0 {
		buf = pb.AppendVarint(append(buf, 64), pb.EncodeZigZag(int64(w.ID)))
	}
	if w.Kind != "" {
		buf = pb.AppendString(append(buf, 74), w.Kind)
	}
	if w.Name != "" {
		buf = pb.AppendString(append(buf, 82), w.Name)
	}
	if w.Offset != 0 {
		buf = pb.AppendVarint(append(buf, 88), uint64(w.Offset))
	}
	if w.Length != 0 {
		buf = pb.AppendVarint(append(buf, 96), uint64(w.Length))
	}
	if w.Async != nil {
		buf = append(buf, 104, byte(pb.EncodeBool(*w.Async)))
	}
	if w.Temporary {
		buf = append(buf, 112, 1)
	}
	if w.Raw {
		buf = append(buf, 120, 1)
	}
	if w.Root != nil {
		buf = appendValue(buf, 130, "", w.Root)
	}
	switch w.T {
	case "array", "object", "map", "set", "graph", "regexp", "error":
		return appendItems(buf, w.V)
	case "loopError":
		return appendValue(buf, 50, "", w.V)
	case "function":
		return buf
	default:
		return appendData(buf, w.V)
	}
}
