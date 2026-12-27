package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/realtime"
	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/service"
	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/webauthn"
)

func TestWebSocketSubscribeSendsRealtimeSnapshot(t *testing.T) {
	t.Parallel()

	server, _ := newWebSocketTestServer(t, stubProtocol{
		realtimeState: func(_ context.Context, uuid string) (service.RealtimeStateOutput, error) {
			return service.RealtimeStateOutput{
				ChannelID:       uuid,
				State:           "waiting",
				Version:         2,
				AdminMode:       "password",
				SecurityProfile: "quick",
				ExpiresAt:       time.Now().Add(time.Minute),
			}, nil
		},
	})
	defer server.Close()

	conn := mustDialWebSocket(t, server.URL, "/api/ws/test-channel")
	defer conn.Close()

	if err := conn.WriteJSON(map[string]any{
		"type": "subscribe",
		"uuid": "test-channel",
	}); err != nil {
		t.Fatalf("write subscribe: %v", err)
	}

	var payload map[string]any
	if err := conn.ReadJSON(&payload); err != nil {
		t.Fatalf("read snapshot: %v", err)
	}

	if payload["type"] != "state_changed" {
		t.Fatalf("payload.type = %v, want state_changed", payload["type"])
	}
	if payload["state"] != "waiting" {
		t.Fatalf("payload.state = %v, want waiting", payload["state"])
	}
	if payload["adminMode"] != "password" {
		t.Fatalf("payload.adminMode = %v, want password", payload["adminMode"])
	}
}

func TestWebSocketPingReturnsPong(t *testing.T) {
	t.Parallel()

	server, _ := newWebSocketTestServer(t, stubProtocol{
		realtimeState: func(_ context.Context, uuid string) (service.RealtimeStateOutput, error) {
			return service.RealtimeStateOutput{
				ChannelID:       uuid,
				State:           "waiting",
				Version:         0,
				AdminMode:       "webauthn",
				SecurityProfile: "secure",
				ExpiresAt:       time.Now().Add(time.Minute),
			}, nil
		},
	})
	defer server.Close()

	conn := mustDialWebSocket(t, server.URL, "/api/ws/test-channel")
	defer conn.Close()

	writeSubscribeAndDiscardInitialState(t, conn)

	if err := conn.WriteJSON(map[string]any{"type": "ping"}); err != nil {
		t.Fatalf("write ping: %v", err)
	}

	var payload map[string]any
	if err := conn.ReadJSON(&payload); err != nil {
		t.Fatalf("read pong: %v", err)
	}
	if payload["type"] != "pong" {
		t.Fatalf("payload.type = %v, want pong", payload["type"])
	}
}

func TestWebSocketBroadcastsStateChanges(t *testing.T) {
	t.Parallel()

	server, hub := newWebSocketTestServer(t, stubProtocol{
		realtimeState: func(_ context.Context, uuid string) (service.RealtimeStateOutput, error) {
			return service.RealtimeStateOutput{
				ChannelID:       uuid,
				State:           "waiting",
				Version:         0,
				AdminMode:       "password",
				SecurityProfile: "quick",
				ExpiresAt:       time.Now().Add(time.Minute),
			}, nil
		},
	})
	defer server.Close()

	conn := mustDialWebSocket(t, server.URL, "/api/ws/test-channel")
	defer conn.Close()

	writeSubscribeAndDiscardInitialState(t, conn)

	if err := hub.PublishState(context.Background(), realtime.StateSnapshot{
		ChannelID:       "test-channel",
		State:           "locked",
		Version:         1,
		AdminMode:       "password",
		SecurityProfile: "quick",
		ReceiverPubFpr:  strings.Repeat("a", 64),
		ExpiresAt:       time.Now().Add(time.Minute),
	}); err != nil {
		t.Fatalf("publish state: %v", err)
	}

	var payload map[string]any
	if err := conn.ReadJSON(&payload); err != nil {
		t.Fatalf("read broadcast: %v", err)
	}

	if payload["state"] != "locked" {
		t.Fatalf("payload.state = %v, want locked", payload["state"])
	}
	if payload["receiverPubFpr"] != strings.Repeat("a", 64) {
		t.Fatalf("payload.receiverPubFpr = %v, want receiver fingerprint", payload["receiverPubFpr"])
	}
}

func TestWebSocketBroadcastsChannelClosed(t *testing.T) {
	t.Parallel()

	server, hub := newWebSocketTestServer(t, stubProtocol{
		realtimeState: func(_ context.Context, uuid string) (service.RealtimeStateOutput, error) {
			return service.RealtimeStateOutput{
				ChannelID:       uuid,
				State:           "delivered",
				Version:         3,
				AdminMode:       "password",
				SecurityProfile: "quick",
				ExpiresAt:       time.Now().Add(time.Minute),
			}, nil
		},
	})
	defer server.Close()

	conn := mustDialWebSocket(t, server.URL, "/api/ws/test-channel")
	defer conn.Close()

	writeSubscribeAndDiscardInitialState(t, conn)

	if err := hub.PublishClosed(context.Background(), "test-channel", realtime.CloseReasonDeleted); err != nil {
		t.Fatalf("publish close: %v", err)
	}

	var payload map[string]any
	if err := conn.ReadJSON(&payload); err != nil {
		t.Fatalf("read close payload: %v", err)
	}
	if payload["type"] != "channel_closed" {
		t.Fatalf("payload.type = %v, want channel_closed", payload["type"])
	}
	if payload["reason"] != "deleted" {
		t.Fatalf("payload.reason = %v, want deleted", payload["reason"])
	}
}

func newWebSocketTestServer(t *testing.T, protocol stubProtocol) (*httptest.Server, *realtime.Hub) {
	t.Helper()

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	hub := realtime.NewHub(logger)
	handler := NewRouter(Dependencies{
		Logger:        logger,
		AllowedOrigin: "http://localhost:5173",
		Realtime:      hub,
		Services: service.New(
			stubChecker{},
			webauthn.NoopVerifier{},
			hub,
			protocol,
			logger,
		),
	})

	server := httptest.NewServer(handler)
	return server, hub
}

func mustDialWebSocket(t *testing.T, serverURL string, path string) *websocket.Conn {
	t.Helper()

	wsURL := "ws" + strings.TrimPrefix(serverURL, "http") + path
	header := http.Header{}
	header.Set("Origin", "http://localhost:5173")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, header)
	if err != nil {
		t.Fatalf("dial websocket: %v", err)
	}
	return conn
}

func writeSubscribeAndDiscardInitialState(t *testing.T, conn *websocket.Conn) {
	t.Helper()

	if err := conn.WriteJSON(map[string]any{
		"type": "subscribe",
		"uuid": "test-channel",
	}); err != nil {
		t.Fatalf("write subscribe: %v", err)
	}

	var payload json.RawMessage
	if err := conn.ReadJSON(&payload); err != nil {
		t.Fatalf("read initial state: %v", err)
	}
}

func TestWebSocketPQ1SubscriptionAndExpiry(t *testing.T) {
	t.Parallel()
	const suite = "MLKEM768-X25519"
	var terminal atomic.Bool
	server, hub := newWebSocketTestServer(t, stubProtocol{realtimeState: func(_ context.Context, uuid string) (service.RealtimeStateOutput, error) {
		if terminal.Load() {
			return service.RealtimeStateOutput{}, &service.ProtocolError{Code: "NOT_FOUND", Status: 404}
		}
		return service.RealtimeStateOutput{ChannelID: uuid, CryptoSuite: suite, State: "waiting", ExpiresAt: time.Now().Add(time.Hour)}, nil
	}})
	defer server.Close()
	for _, bad := range []string{
		`{"type":"subscribe","uuid":"test-channel"}`,
		`{"type":"subscribe","uuid":"test-channel","cryptoSuite":null}`,
		`{"type":"subscribe","uuid":"test-channel","uuid":"test-channel","cryptoSuite":"MLKEM768-X25519"}`,
		`{"type":"ping","cryptoSuite":"MLKEM768-X25519","uuid":"test-channel"}`,
	} {
		conn := mustDialWebSocket(t, server.URL, "/api/ws/test-channel")
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		if err := conn.WriteMessage(websocket.TextMessage, []byte(bad)); err != nil {
			t.Fatal(err)
		}
		if _, _, err := conn.ReadMessage(); !websocket.IsCloseError(err, realtime.CloseInvalidPayload) {
			t.Fatalf("invalid frame: %v", err)
		}
	}
	conn := mustDialWebSocket(t, server.URL, "/api/ws/test-channel")
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(4 * time.Second))
	if err := conn.WriteJSON(map[string]string{"type": "subscribe", "uuid": "test-channel", "cryptoSuite": suite}); err != nil {
		t.Fatal(err)
	}
	read := func(state string) {
		t.Helper()
		var msg map[string]any
		if err := conn.ReadJSON(&msg); err != nil {
			t.Fatal(err)
		}
		if msg["state"] != state || msg["cryptoSuite"] != suite {
			t.Fatalf("state: %v", msg)
		}
	}
	read("waiting")
	publish := func(s realtime.StateSnapshot) {
		t.Helper()
		if err := hub.PublishState(context.Background(), s); err != nil {
			t.Fatal(err)
		}
	}
	s := realtime.StateSnapshot{ChannelID: "test-channel", CryptoSuite: suite, State: "locked", ReceiverPubFpr: strings.Repeat("a", 64), ExpiresAt: time.Now().Add(time.Hour)}
	publish(s)
	read("locked")
	s.State = "waiting"
	publish(s)
	s.CryptoSuite = ""
	s.Version = 3
	publish(s)
	s.State = "delivered"
	s.Version = 1
	s.CryptoSuite = suite
	s.ExpiresAt = time.Now().Add(400 * time.Millisecond)
	publish(s)
	read("delivered")
	terminal.Store(true)
	s.Version = 0
	s.ExpiresAt = time.Now().Add(time.Hour)
	publish(s)
	var msg map[string]any
	if err := conn.ReadJSON(&msg); err != nil || msg["type"] != "channel_closed" || msg["reason"] != "expired" || msg["cryptoSuite"] != nil {
		t.Fatalf("expiry: %v %v", msg, err)
	}
}

func TestWebSocketRechecksExpiryBeforeTerminalNotification(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	checked := make(chan struct{}, 1)
	server, _ := newWebSocketTestServer(t, stubProtocol{realtimeState: func(_ context.Context, id string) (service.RealtimeStateOutput, error) {
		if calls.Add(1) == 1 {
			return service.RealtimeStateOutput{ChannelID: id, State: "locked", ExpiresAt: time.Now().Add(75 * time.Millisecond)}, nil
		}
		select {
		case checked <- struct{}{}:
		default:
		}
		return service.RealtimeStateOutput{ChannelID: id, State: "delivered", Version: 1, ExpiresAt: time.Now().Add(time.Hour)}, nil
	}})
	defer server.Close()
	conn := mustDialWebSocket(t, server.URL, "/api/ws/test-channel")
	defer conn.Close()
	select {
	case <-checked:
	case <-time.After(3 * time.Second):
		t.Fatal("no expiry recheck")
	}
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if err := conn.WriteJSON(map[string]string{"type": "subscribe", "uuid": "test-channel"}); err != nil {
		t.Fatal(err)
	}
	var msg map[string]any
	if err := conn.ReadJSON(&msg); err != nil || msg["state"] != "delivered" || msg["cryptoSuite"] != nil {
		t.Fatalf("unexpected terminal state: %v %v", msg, err)
	}
}

func TestWebSocketDeletionBeforeSubscribeOnlyDisconnects(t *testing.T) {
	t.Parallel()
	server, hub := newWebSocketTestServer(t, stubProtocol{realtimeState: func(_ context.Context, id string) (service.RealtimeStateOutput, error) {
		return service.RealtimeStateOutput{ChannelID: id, CryptoSuite: "MLKEM768-X25519", State: "waiting", ExpiresAt: time.Now().Add(time.Hour)}, nil
	}})
	defer server.Close()
	conn := mustDialWebSocket(t, server.URL, "/api/ws/test-channel")
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	// A heartbeat ensures registration has completed without subscribing.
	if err := conn.WriteJSON(map[string]string{"type": "ping"}); err != nil {
		t.Fatal(err)
	}
	var msg map[string]any
	if err := conn.ReadJSON(&msg); err != nil || msg["type"] != "pong" {
		t.Fatalf("heartbeat: %v %v", msg, err)
	}
	if err := hub.PublishClosed(context.Background(), "test-channel", realtime.CloseReasonDeleted); err != nil {
		t.Fatal(err)
	}
	if _, _, err := conn.ReadMessage(); !websocket.IsCloseError(err, realtime.CloseGoingAway) {
		t.Fatalf("unbound client received a terminal frame: %v", err)
	}
}
