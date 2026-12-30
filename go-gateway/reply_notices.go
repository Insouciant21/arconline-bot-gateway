package main

import (
	"context"
	"time"
)

type replyAttempts struct {
	pending          int
	unconfirmedUntil int64
	settled          chan struct{}
}

func (s *sessionGates) startRealReply(p replyToken, rejectNoticesOnUncertainty bool) func(apiResponse) {
	s.mu.Lock()
	if s.activity == nil {
		s.activity = make(map[string]*replyAttempts)
	}
	entry := s.activity[p.SessionID]
	if entry == nil {
		entry = &replyAttempts{}
		s.activity[p.SessionID] = entry
	}
	if entry.pending == 0 {
		entry.settled = make(chan struct{})
	}
	entry.pending++
	s.mu.Unlock()
	return func(result apiResponse) {
		s.mu.Lock()
		defer s.mu.Unlock()
		if rejectNoticesOnUncertainty && (result.unknown || result.retryable) {
			entry.unconfirmedUntil = max(entry.unconfirmedUntil, p.ExpiresAt)
		}
		entry.pending--
		if entry.pending == 0 {
			close(entry.settled)
			if entry.unconfirmedUntil <= time.Now().UnixMilli() {
				delete(s.activity, p.SessionID)
			}
		}
	}
}

func (s *sessionGates) noticeStatus(session string) (waiting <-chan struct{}, unconfirmed bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entry := s.activity[session]
	if entry == nil {
		return nil, false
	}
	if entry.pending > 0 {
		waiting = entry.settled
	}
	return waiting, entry.unconfirmedUntil > time.Now().UnixMilli()
}

func (s *sessionGates) pruneNoticeState(now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, entry := range s.activity {
		if entry.pending == 0 && entry.unconfirmedUntil <= now.UnixMilli() {
			delete(s.activity, id)
		}
	}
}

func (g *gateway) pendingNotice(ctx context.Context, worker workerIdentity, p replyToken, message wireObject, delay time.Duration) {
	if !g.tasks.admit() {
		return
	}
	go func() {
		defer g.tasks.done()
		deadline := time.UnixMilli(p.ExpiresAt)
		ctx, cancel := context.WithDeadline(ctx, deadline)
		defer cancel()
		timer := time.NewTimer(delay)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return
		case <-g.stopNotices:
			return
		case <-timer.C:
		}
		for {
			result := g.sendReply(ctx, worker, p, message, "", false)
			if result.noticeWait == nil {
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-g.stopNotices:
				return
			case <-result.noticeWait:
			}
		}
	}()
}
