package httpapi

import (
	"context"
	"testing"
	"time"
)

func TestProxyTargetAuthorizerRejectsRevokedUploadTargets(t *testing.T) {
	authorizer := newProxyTargetAuthorizer("test-secret")
	authorizer.now = func() time.Time {
		return time.Unix(1_700_000_000, 0).UTC()
	}

	session, err := authorizer.IssueUploadSession(legacyInitiateRequest(1, 4), authorizer.now().Add(time.Minute))
	if err != nil {
		t.Fatalf("IssueUploadSession() error = %v", err)
	}
	target, err := authorizer.IssueUploadTarget(session, 0, time.Minute)
	if err != nil {
		t.Fatalf("IssueUploadTarget() error = %v", err)
	}

	authorizer.RevokeUpload(session)

	if _, ok := authorizer.UploadSession(session); ok {
		t.Fatal("UploadSession() accepted a revoked upload")
	}
	if _, ok := authorizer.UploadTarget(target); ok {
		t.Fatal("UploadTarget() accepted a revoked upload")
	}
}

func TestOnlyDirectRSAGrantsRequireTracking(t *testing.T) {
	a := newProxyTargetAuthorizer("test-secret")
	ctx := t.Context()
	until := time.Now().Add(time.Minute)
	if a.recordGrant(ctx, true, "", until) == nil {
		t.Fatal("untracked RSA grant accepted")
	}
	if a.recordGrant(ctx, false, "", until) != nil || a.recordGrant(ctx, true, "MLKEM768-X25519", until) != nil {
		t.Fatal("unrelated grants blocked")
	}
	var recorded time.Time
	a.recordRSAGrant = func(_ context.Context, at time.Time) error { recorded = at; return nil }
	if err := a.recordGrant(ctx, true, "", until); err != nil || !recorded.Equal(until) {
		t.Fatalf("recorded deadline %v: %v", recorded, err)
	}
}
