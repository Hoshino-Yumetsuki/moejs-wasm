//go:build js && wasm

package main

import (
	"errors"
	"syscall"
	"syscall/js"
	"time"
)

// A fixed clock stays in WASM. Dynamic clocks return Unix milliseconds;
// the guest clock never drives timers or execution deadlines.
func (b *bridge) clock(w wireValue) func() time.Time {
	switch v := w.V.(type) {
	case float64:
		now := time.UnixMilli(int64(v))
		return func() time.Time { return now }
	case *hostCallback:
		return func() time.Time {
			reply, err := b.callHost(v.id, []wireValue{}, wireValue{T: "undefined"})
			if ms, ok := reply.V.(float64); ok && err == nil {
				return time.UnixMilli(int64(ms))
			}
			// Clock cannot return an error. Stop the guest rather than silently
			// falling back to the real clock or replacing an existing interrupt.
			if !b.rt.Realm().Interrupted() {
				if err == nil {
					err = wireError("invalid clock result")
				}
				b.rt.Interrupt(err)
			}
			return time.Time{}
		}
	}
	return nil
}

// initLocalZone gives time.Local the host zone's rules, as initLocal does for $TZ on unix.
func initLocalZone(global js.Value) {
	name := global.Get("__moeTimeZone")
	if name.Type() != js.TypeString {
		return
	}
	// A zone Go does not know keeps js/wasm's fixed offset, which still matches the host's Date.
	if loc, err := loadLocation(name.String()); err == nil {
		time.Local = loc
	}
}

// loadLocation is time.LoadLocation as on a host whose zoneinfo lacks name: js/wasm's fs stub answers ENOSYS.
func loadLocation(name string) (*time.Location, error) {
	loc, err := time.LoadLocation(name)
	if errors.Is(err, syscall.ENOSYS) {
		return nil, errors.New("unknown time zone " + name)
	}
	return loc, err
}
