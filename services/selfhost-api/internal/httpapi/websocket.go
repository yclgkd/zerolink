package httpapi

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"time"

	"github.com/gorilla/websocket"

	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/realtime"
	"github.com/yclgkd/ZeroLink/services/selfhost-api/internal/service"
)

const wsSubscribeTimeout = 5 * time.Second

type wsClientMessage struct {
	CryptoSuite string `json:"cryptoSuite,omitempty"`
	Type        string `json:"type"`
	UUID        string `json:"uuid,omitempty"`
}

func websocketHandler(
	protocolService service.Protocol,
	hub *realtime.Hub,
	logger *slog.Logger,
	allowedOrigin string,
) http.HandlerFunc {
	if protocolService == nil || hub == nil {
		return websocketPlaceholder(logger)
	}

	normalizedAllowedOrigin := normalizeOrigin(allowedOrigin)
	if normalizedAllowedOrigin == "" && logger != nil {
		logger.Warn("websocket origin check disabled: SELFHOST_API_RP_ORIGIN is not set")
	}

	return func(w http.ResponseWriter, r *http.Request) {
		if !isWebSocketUpgrade(r) {
			w.Header().Set("Connection", "Upgrade")
			w.Header().Set("Upgrade", "websocket")
			writeError(logger, w, http.StatusUpgradeRequired, "BAD_REQUEST", "websocket upgrade required")
			return
		}

		uuid := r.PathValue("uuid")
		initial, err := protocolService.RealtimeState(r.Context(), uuid)
		if err != nil {
			writeProtocolError(logger, w, err)
			return
		}

		if initial.ChannelID != uuid {
			writeError(logger, w, http.StatusNotFound, "NOT_FOUND", "channel gone")
			return
		}
		upgrader := websocket.Upgrader{
			CheckOrigin: func(request *http.Request) bool {
				return websocketOriginAllowed(request, normalizedAllowedOrigin)
			},
		}

		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			if logger != nil {
				logger.Warn("upgrade websocket", "channel_id", uuid, "error", err)
			}
			return
		}

		client, err := hub.Register(toRealtimeSnapshot(initial), conn, func(ctx context.Context, id string) (realtime.StateSnapshot, error) {
			current, err := protocolService.RealtimeState(ctx, id)
			var pe *service.ProtocolError
			if errors.As(err, &pe) && pe.Status == http.StatusNotFound {
				return realtime.StateSnapshot{}, nil
			}
			return toRealtimeSnapshot(current), err
		})
		if err != nil {
			_ = conn.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(websocket.CloseTryAgainLater, "connection limit reached"),
				time.Now().Add(time.Second),
			)
			_ = conn.Close()
			return
		}
		defer func() {
			hub.Unregister(client)
			_ = conn.Close()
		}()

		conn.SetReadLimit(maxWebSocketClientMessageBytes)
		_ = conn.SetReadDeadline(time.Now().Add(wsSubscribeTimeout))

		for {
			_, payload, err := conn.ReadMessage()
			if err != nil {
				if websocket.IsUnexpectedCloseError(
					err,
					websocket.CloseNormalClosure,
					websocket.CloseGoingAway,
					realtime.CloseChannelGone,
					realtime.CloseInvalidPayload,
					realtime.CloseSubscribeTimeout,
				) && logger != nil {
					logger.Debug("read websocket message", "channel_id", uuid, "error", err)
				}

				var netErr net.Error
				if errors.As(err, &netErr) && netErr.Timeout() {
					hub.CloseClient(client, realtime.CloseSubscribeTimeout, "subscribe timeout")
				}
				return
			}

			msg, ok := parseWebSocketClientMessage(payload)
			if !ok {
				hub.CloseClient(client, realtime.CloseInvalidPayload, "invalid message")
				return
			}

			switch msg.Type {
			case "subscribe":
				if msg.UUID != uuid || initial.CryptoSuite != msg.CryptoSuite {
					hub.CloseClient(client, realtime.CloseInvalidPayload, "channel mismatch")
					return
				}

				snapshot, err := protocolService.RealtimeState(r.Context(), uuid)
				if err != nil {
					hub.CloseClient(client, realtime.CloseChannelGone, "channel gone")
					return
				}

				if snapshot.ChannelID != uuid || snapshot.CryptoSuite != msg.CryptoSuite {
					hub.CloseClient(client, realtime.CloseInvalidPayload, "channel mismatch")
					return
				}
				hub.Subscribe(client)
				_ = conn.SetReadDeadline(time.Time{})
				if err := hub.SendState(client, toRealtimeSnapshot(snapshot)); err != nil {
					hub.CloseClient(client, realtime.CloseChannelGone, "send failed")
					return
				}
			case "ping":
				if err := hub.SendPong(client); err != nil {
					hub.CloseClient(client, realtime.CloseChannelGone, "send failed")
					return
				}
			default:
				hub.CloseClient(client, realtime.CloseInvalidPayload, "invalid message")
				return
			}
		}
	}
}

func parseWebSocketClientMessage(payload []byte) (wsClientMessage, bool) {
	var msg wsClientMessage
	if err := decodeChannelJSON(payload, &msg); err != nil {
		return wsClientMessage{}, false
	}

	switch msg.Type {
	case "subscribe":
		return msg, msg.UUID != ""
	case "ping":
		return msg, msg.UUID == "" && msg.CryptoSuite == ""
	default:
		return wsClientMessage{}, false
	}
}

func websocketOriginAllowed(r *http.Request, allowedOrigin string) bool {
	if allowedOrigin == "" {
		return true
	}

	requestOrigin := normalizeOrigin(r.Header.Get("Origin"))
	return requestOrigin == allowedOrigin
}

func toRealtimeSnapshot(state service.RealtimeStateOutput) realtime.StateSnapshot {
	return realtime.StateSnapshot{
		CryptoSuite:     state.CryptoSuite,
		ChannelID:       state.ChannelID,
		State:           state.State,
		Version:         state.Version,
		AdminMode:       state.AdminMode,
		SecurityProfile: state.SecurityProfile,
		ReceiverPubFpr:  state.ReceiverPubFpr,
		ExpiresAt:       state.ExpiresAt,
	}
}
