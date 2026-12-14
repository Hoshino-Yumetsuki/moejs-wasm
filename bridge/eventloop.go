//go:build js && wasm

package main

import (
	"reflect"
	"runtime/debug"
	"sync"
	"sync/atomic"
	"time"

	"github.com/MoeForge/moejs"
	"github.com/MoeForge/moejs/eventloop"
	"github.com/MoeForge/moejs/webapi"
)

// The control lock serializes access while the native loop is paused.
// Only a native loop task, or the host between runs, touches guest values.
type loopState struct {
	control     sync.Mutex
	closed      atomic.Bool
	loopStopped atomic.Bool
	// implicitStart is the run newRuntime started, which the first start or run takes over.
	implicitStart   atomic.Bool
	loop            *eventloop.Loop
	webAPI          *webapi.API
	loopDone        chan struct{}
	pollTaskTimeout func()
}

func (b *bridge) accept(raw []byte) {
	req, err := parseRequest(raw)
	if err != nil {
		b.respond(req.ID, nil, err)
		return
	}
	switch req.Op {
	case "moduleResult":
		b.acceptModuleResult(*req.reply)
		return
	case "interruptWord":
		// Only a worker reads the word; an adapter that forwards it here gets no effect.
		return
	case "close":
		b.closeRuntime(req.ID)
		return
	}
	if req.Op == "settle" && req.payloadErr == nil && b.acceptHostSettlement(&req.p) {
		return
	}
	if b.acceptNested(req) {
		return
	}
	if req.Op == "loopTaskContext" {
		// Never enqueue the query: that would create a task with its own deadline.
		b.respond(req.ID, wireValue{T: "null"}, nil)
		return
	}
	if req.Op == "interrupt" {
		b.acceptControl(req)
		b.noteInterrupt(req.p.InterruptSeq)
		return
	}
	b.control.Lock()
	defer b.control.Unlock()
	if b.closed.Load() {
		b.respond(req.ID, nil, wireError("bridge closed"))
		return
	}
	if b.acceptControl(req) {
		return
	}
	// An async host function's result settles in a loop task, as upstream NewPromise's does.
	if req.Op == "settle" && req.payloadErr == nil && b.loop != nil && !b.loopStopped.Load() {
		eventloop.Post(b.loop, func(*moejs.Runtime) error {
			err := b.guard(func() error { return b.settleHostCall(&req.p) })
			b.poll()
			return err
		})
		return
	}
	if b.loop == nil || b.loopStopped.Load() {
		if b.loopDone != nil {
			<-b.loopDone
		}
		b.dispatch(req)
		return
	}
	if !b.loop.RunOnLoop(func(_ *moejs.Runtime) { b.dispatch(req) }) {
		b.respond(req.ID, nil, eventloop.ErrTerminated)
	}
}

func (b *bridge) initializeLoop(o *loopOptions) error {
	opts := eventloop.Options{}
	var onStop *hostCallback
	if o != nil {
		opts.ResetMemoryPerTask = o.ResetMemoryPerTask
		if o.TaskTimeoutMs > 0 {
			opts.TaskTimeout = max(1, time.Duration(o.TaskTimeoutMs*float64(time.Millisecond)))
		}
		onStop, _ = o.OnStop.V.(*hostCallback)
		if cb, ok := o.OnError.V.(*hostCallback); ok {
			opts.OnError = func(err error) { b.notifyLoop(cb, err) }
		}
		if cb, ok := o.OnIdle.V.(*hostCallback); ok {
			opts.OnIdle = func() {
				_, _ = b.callHost(cb.id, []wireValue{}, wireValue{T: "undefined"})
			}
		}
		if cb, ok := o.OnWake.V.(*hostCallback); ok {
			opts.OnWake = func() error {
				_, err := b.callHost(cb.id, []wireValue{}, wireValue{T: "undefined"})
				return err
			}
		}
	}
	opts.OnStop = func(err error) {
		b.loopStopped.Store(true)
		b.implicitStart.Store(false)
		if !b.closed.Load() {
			if onStop != nil {
				b.notifyLoop(onStop, err)
			}
			if err != nil {
				b.loopFailed(err)
			}
		}
		// OnStop runs before ReleaseScratch and exit. Join off the loop so the
		// next request cannot touch the realm until both have finished.
		go func() {
			b.loop.Stop()
			close(b.loopDone)
		}()
	}
	loop, err := eventloop.New(b.rt, opts)
	if err != nil {
		return err
	}
	b.loop, b.loopDone = loop, nil
	b.pollTaskTimeout = nil
	if opts.TaskTimeout > 0 {
		b.pollTaskTimeout = any(loop).(interface{ PollTaskTimeout() }).PollTaskTimeout
	}
	b.loopStopped.Store(true)
	b.implicitStart.Store(false)
	return nil
}

// Both hooks run synchronously on the loop, with live guest error values.
func (b *bridge) notifyLoop(cb *hostCallback, err error) {
	arg := wireValue{T: "null"}
	if err != nil {
		arg = wireValue{T: "loopError", V: b.errorPayload(err)}
	}
	_, _ = b.callHost(cb.id, []wireValue{arg}, wireValue{T: "undefined"})
}

func (b *bridge) startLoop() error {
	b.loopDone = make(chan struct{})
	b.loopStopped.Store(false)
	if err := b.loop.Start(); err != nil {
		b.loopStopped.Store(true)
		close(b.loopDone)
		return err
	}
	return nil
}

func (b *bridge) runLoop(id int, fn func(*moejs.Runtime) error, fnFailed *bool) {
	b.loopStopped.Store(false)
	done := make(chan struct{})
	b.loopDone = done
	go func() {
		var err error
		defer func() {
			if value := recover(); value != nil {
				err = &moejs.InternalError{Value: value, Stack: debug.Stack()}
			}
			b.loopStopped.Store(true)
			if !b.closed.Load() {
				// A fn error is Run's result, not a loop failure.
				if err != nil && !*fnFailed {
					b.loopFailed(err)
				}
				b.respond(id, nil, err)
			}
			close(done)
		}()
		err = b.loop.Run(fn)
	}()
}

func (b *bridge) taskContext(id int) {
	if b.loop != nil {
		if ctx := b.loop.TaskContext(); ctx != nil {
			value, err := b.encodeNative(reflect.ValueOf(ctx))
			b.respond(id, value, err)
			return
		}
	}
	b.respond(id, wireValue{T: "null"}, nil)
}

// A timed-out task can be parked waiting for a synchronous host call or
// importer. Interrupting the interpreter alone cannot wake these waits.
func waitForReply[T any](b *bridge, ch <-chan T) T {
	if b.pollTaskTimeout != nil {
		if ctx := b.loop.TaskContext(); ctx != nil {
			select {
			case reply := <-ch:
				return reply
			case <-ctx.Done():
				err := &moejs.InterruptedError{Value: eventloop.ErrTaskTimeout}
				payload := b.errorPayload(err)
				buf := appendValue(newFrame(eventFrame, 0), frameField, "kind", "taskTimeout")
				b.post(appendValue(buf, frameField, "error", payload))
				b.interruptModules(err)
				b.closeHostCalls(payload)
			}
		}
	}
	return <-ch
}

func (b *bridge) loopFailed(err error) {
	// Interrupts, memory limits, and uncaught callback exceptions pause the loop;
	// neither the endpoint nor WebAPI is destroyed. ClearInterrupt permits reuse.
	b.rejectPending(err)
}

func (b *bridge) waitLoop() {
	if b.loop == nil {
		return
	}
	b.loop.Stop()
	if b.loopDone != nil {
		<-b.loopDone
	}
}

func (b *bridge) closeRuntime(id int) {
	if b.closed.Swap(true) {
		return
	}
	b.wakeInterruptPolls()
	b.closeModules()
	b.closeHostCalls(errorPayload{Kind: "closed", Name: "Error", Message: "MoeJS runtime is closed"})
	b.control.Lock()
	defer b.control.Unlock()
	b.closeWebAPI()
	if b.loop != nil {
		b.loop.Terminate()
		if b.loopDone != nil {
			<-b.loopDone
		}
	}
	b.releaseControl()
	b.releaseValues()
	b.releaseNatives()
	clear(b.hostCalls)
	clear(b.modules)
	clear(b.linkedModules)
	clear(b.importedModules)
	clear(b.scripts)
	b.rt = nil
	b.respond(id, nil, nil)
	close(b.shutdown)
}

func (b *bridge) observePending(pending *pendingOperation, value moejs.Value) {
	if pending.observed == value.AsObject() {
		return
	}
	observer, ok := any(b.rt.Realm()).(interface {
		ObservePromise(moejs.Value, func()) bool
	})
	if !ok {
		panic("promise observation support missing: build with scripts/build-wasm.mjs")
	}
	pending.observed = value.AsObject()
	observer.ObservePromise(value, b.poll)
}
