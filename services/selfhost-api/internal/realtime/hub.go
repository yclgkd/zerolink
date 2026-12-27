package realtime

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const maxConnectionsPerChannel = 10

var ErrConnectionLimitReached = errors.New("connection limit reached")

const (
	CloseNormal           = 1000
	CloseGoingAway        = 1001
	CloseChannelGone      = 4000
	CloseInvalidPayload   = 4001
	CloseSubscribeTimeout = 4002
)

type CloseReason string

const (
	CloseReasonDeleted CloseReason = "deleted"
	CloseReasonExpired CloseReason = "expired"
)

type StateSnapshot struct {
	CryptoSuite     string
	ChannelID       string
	State           string
	Version         int64
	AdminMode       string
	SecurityProfile string
	ReceiverPubFpr  string
	ExpiresAt       time.Time
}

type Publisher interface {
	PublishState(ctx context.Context, snapshot StateSnapshot) error
	PublishClosed(ctx context.Context, channelID string, reason CloseReason) error
	Close() error
}

type Hub struct {
	logger   *slog.Logger
	mu       sync.RWMutex
	channels map[string]*channelGroup
	closed   bool
}

type Client struct {
	channelID string
	conn      *websocket.Conn

	writeMu    sync.Mutex
	stateMu    sync.RWMutex
	subscribed bool
}

// SnapshotLookup returns an empty snapshot for confirmed expiry or deletion.
type SnapshotLookup func(context.Context, string) (StateSnapshot, error)

type channelGroup struct {
	lookup  SnapshotLookup
	clients map[*Client]struct{}
	latest  StateSnapshot
	timer   *time.Timer
}

type NopHub struct{}

func NewHub(logger *slog.Logger) *Hub {
	if logger == nil {
		logger = slog.Default()
	}

	return &Hub{
		logger:   logger,
		channels: make(map[string]*channelGroup),
	}
}

func (h *Hub) Register(initial StateSnapshot, conn *websocket.Conn, lookup SnapshotLookup) (*Client, error) {
	h.mu.Lock()
	defer h.mu.Unlock()

	channelID := initial.ChannelID
	if h.closed {
		return nil, ErrConnectionLimitReached
	}

	group := h.channels[channelID]
	if group == nil {
		group = &channelGroup{
			clients: make(map[*Client]struct{}), lookup: lookup,
		}
		h.channels[channelID] = group
	}
	if len(group.clients) >= maxConnectionsPerChannel {
		return nil, ErrConnectionLimitReached
	}

	client := &Client{
		channelID: channelID,
		conn:      conn,
	}
	if group.latest.ChannelID != "" && group.latest.CryptoSuite != initial.CryptoSuite {
		return nil, errors.New("channel suite changed")
	}
	group.clients[client] = struct{}{}
	h.updateLocked(group, initial)

	return client, nil
}

func (h *Hub) Unregister(client *Client) {
	if client == nil {
		return
	}

	h.mu.Lock()
	defer h.mu.Unlock()

	group := h.channels[client.channelID]
	if group == nil {
		return
	}

	delete(group.clients, client)
	if len(group.clients) > 0 {
		return
	}

	if group.timer != nil {
		group.timer.Stop()
	}
	delete(h.channels, client.channelID)
}

func (h *Hub) PublishState(_ context.Context, snapshot StateSnapshot) error {
	h.mu.Lock()
	updated := h.updateLocked(h.channels[snapshot.ChannelID], snapshot)
	h.mu.Unlock()
	if !updated {
		return nil
	}
	for _, client := range h.snapshotClients(snapshot.ChannelID) {
		if err := h.writeLatest(client); err != nil {
			h.closeClient(client, CloseChannelGone, "send failed")
			h.Unregister(client)
		}
	}

	return nil
}

func (h *Hub) PublishClosed(_ context.Context, channelID string, reason CloseReason) error {
	clients := h.releaseChannel(channelID)
	if len(clients) == 0 {
		return nil
	}

	message := channelClosedMessage{
		Type:   "channel_closed",
		Reason: string(reason),
	}

	for _, client := range clients {
		if !client.isSubscribed() {
			h.closeClient(client, CloseGoingAway, "refresh channel")
			continue
		}
		if err := h.writeJSON(client, message); err != nil {
			h.logger.Debug("write websocket close payload", "channel_id", channelID, "error", err)
		}
		h.closeClient(client, CloseChannelGone, string(reason))
	}

	return nil
}

func (h *Hub) SendState(client *Client, snapshot StateSnapshot) error {
	if client == nil {
		return nil
	}

	h.mu.Lock()
	group := h.channels[client.channelID]
	if group == nil || client.channelID != snapshot.ChannelID || group.latest.CryptoSuite != snapshot.CryptoSuite {
		h.mu.Unlock()
		return errors.New("channel mismatch")
	}
	if _, ok := group.clients[client]; !ok {
		h.mu.Unlock()
		return errors.New("channel gone")
	}
	h.updateLocked(group, snapshot)
	h.mu.Unlock()
	return h.writeLatest(client)
}

// Resolve the current state after waiting for earlier writes. A delayed
// subscriber or publisher must never roll back the version or the expiry.
func (h *Hub) writeLatest(client *Client) error {
	client.writeMu.Lock()
	defer client.writeMu.Unlock()
	h.mu.RLock()
	group := h.channels[client.channelID]
	if group == nil {
		h.mu.RUnlock()
		return nil
	}
	_, active := group.clients[client]
	snapshot := group.latest
	h.mu.RUnlock()
	if !active || !time.Now().Before(snapshot.ExpiresAt) {
		return nil
	}
	deadline := time.Now().Add(writeDeadline)
	if snapshot.ExpiresAt.Before(deadline) {
		deadline = snapshot.ExpiresAt
	}
	_ = client.conn.SetWriteDeadline(deadline)
	return client.conn.WriteJSON(stateChangedMessage{
		Type: "state_changed", CryptoSuite: snapshot.CryptoSuite, State: snapshot.State, Version: snapshot.Version,
		AdminMode: snapshot.AdminMode, SecurityProfile: snapshot.SecurityProfile, ReceiverPubFpr: snapshot.ReceiverPubFpr,
	})
}

func (h *Hub) SendPong(client *Client) error {
	if client == nil {
		return nil
	}

	return h.writeJSON(client, pongMessage{Type: "pong"})
}

func (h *Hub) Subscribe(client *Client) {
	if client == nil {
		return
	}

	client.stateMu.Lock()
	client.subscribed = true
	client.stateMu.Unlock()
}

func (h *Hub) CloseClient(client *Client, code int, reason string) {
	if client == nil {
		return
	}
	h.closeClient(client, code, reason)
}

func (h *Hub) Close() error {
	h.mu.Lock()
	channels := h.channels
	h.channels = make(map[string]*channelGroup)
	h.closed = true
	h.mu.Unlock()

	for _, group := range channels {
		if group.timer != nil {
			group.timer.Stop()
		}
		for client := range group.clients {
			h.closeClient(client, CloseGoingAway, "server shutdown")
		}
	}

	return nil
}

func (NopHub) PublishState(context.Context, StateSnapshot) error {
	return nil
}

func (NopHub) PublishClosed(context.Context, string, CloseReason) error {
	return nil
}

func (NopHub) Close() error {
	return nil
}

func (h *Hub) snapshotClients(channelID string) []*Client {
	h.mu.RLock()
	defer h.mu.RUnlock()

	group := h.channels[channelID]
	if group == nil || len(group.clients) == 0 {
		return nil
	}

	clients := make([]*Client, 0, len(group.clients))
	for client := range group.clients {
		if !client.isSubscribed() {
			continue
		}
		clients = append(clients, client)
	}
	return clients
}

func (h *Hub) releaseChannel(channelID string) []*Client {
	h.mu.Lock()
	defer h.mu.Unlock()

	group := h.channels[channelID]
	if group == nil {
		return nil
	}

	if group.timer != nil {
		group.timer.Stop()
	}

	clients := make([]*Client, 0, len(group.clients))
	for client := range group.clients {
		clients = append(clients, client)
	}
	delete(h.channels, channelID)
	return clients
}

// Waiting and locked both use version zero. Only delivery can change expiry.
func (h *Hub) updateLocked(group *channelGroup, snapshot StateSnapshot) bool {
	if group == nil {
		return false
	}
	last := group.latest
	// Registration may have observed a committed change before its broadcast.
	if last == snapshot && time.Now().Before(last.ExpiresAt) {
		return true
	}
	if last.ChannelID != "" && (last.CryptoSuite != snapshot.CryptoSuite || last.Version > snapshot.Version ||
		(last.Version == snapshot.Version && (last.State != "waiting" || snapshot.State != "locked"))) {
		return false
	}
	if last.ChannelID != "" && last.Version == snapshot.Version {
		snapshot.ExpiresAt = last.ExpiresAt
	}
	group.latest = snapshot
	if group.timer != nil {
		group.timer.Stop()
	}
	group.timer = time.AfterFunc(time.Until(snapshot.ExpiresAt), func() {
		h.handleChannelExpiry(group, snapshot)
	})
	return true
}

func (h *Hub) handleChannelExpiry(group *channelGroup, expected StateSnapshot) {
	// A concurrent delivery can commit before its broadcast reaches the hub.
	// Only a confirmed terminal read may trigger client-side key cleanup.
	channelID := expected.ChannelID
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	current, err := group.lookup(ctx, channelID)
	h.mu.Lock()
	if h.channels[channelID] != group || group.latest != expected {
		h.mu.Unlock()
		return
	}
	if err == nil && current.ChannelID == channelID && time.Now().Before(current.ExpiresAt) && h.updateLocked(group, current) {
		h.mu.Unlock()
		for _, client := range h.snapshotClients(channelID) {
			if err := h.writeLatest(client); err != nil {
				h.closeClient(client, CloseGoingAway, "send failed")
			}
		}
		return
	}

	if group.timer != nil {
		group.timer.Stop()
	}
	clients := make([]*Client, 0, len(group.clients))
	for client := range group.clients {
		clients = append(clients, client)
	}
	delete(h.channels, channelID)
	h.mu.Unlock()

	message := channelClosedMessage{
		Type:   "channel_closed",
		Reason: string(CloseReasonExpired),
	}
	for _, client := range clients {
		if err != nil || current.ChannelID != "" || !client.isSubscribed() {
			h.closeClient(client, CloseGoingAway, "refresh channel")
			continue
		}
		if err := h.writeJSON(client, message); err != nil {
			h.logger.Debug("write websocket close payload", "channel_id", channelID, "error", err)
		}
		h.closeClient(client, CloseChannelGone, string(CloseReasonExpired))
	}
}

const writeDeadline = 10 * time.Second

func (h *Hub) writeJSON(client *Client, payload any) error {
	data, err := json.Marshal(payload)
	if err != nil {
		return err
	}

	client.writeMu.Lock()
	defer client.writeMu.Unlock()
	_ = client.conn.SetWriteDeadline(time.Now().Add(writeDeadline))
	return client.conn.WriteMessage(websocket.TextMessage, data)
}

func (c *Client) isSubscribed() bool {
	c.stateMu.RLock()
	defer c.stateMu.RUnlock()
	return c.subscribed
}

func (h *Hub) closeClient(client *Client, code int, reason string) {
	client.writeMu.Lock()
	defer client.writeMu.Unlock()

	deadline := time.Now().Add(time.Second)
	_ = client.conn.SetWriteDeadline(deadline)
	_ = client.conn.WriteControl(
		websocket.CloseMessage,
		websocket.FormatCloseMessage(code, reason),
		deadline,
	)
	_ = client.conn.Close()
}

type stateChangedMessage struct {
	CryptoSuite     string `json:"cryptoSuite,omitempty"`
	Type            string `json:"type"`
	State           string `json:"state"`
	Version         int64  `json:"version"`
	AdminMode       string `json:"adminMode"`
	SecurityProfile string `json:"securityProfile"`
	ReceiverPubFpr  string `json:"receiverPubFpr,omitempty"`
}

type channelClosedMessage struct {
	Type   string `json:"type"`
	Reason string `json:"reason"`
}

type pongMessage struct {
	Type string `json:"type"`
}
