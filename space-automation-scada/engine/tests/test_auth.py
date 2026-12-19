from datetime import datetime, timezone

from bson import ObjectId

from conftest import TEST_INTERNAL, add_user, bearer, make_token


def code(r):
    return r.json()["detail"]["code"]


def test_no_token_and_malformed_header(client):
    assert code(client.get("/api/v1/scada/me")) == "NO_TOKEN"
    assert code(client.get("/api/v1/scada/me", headers={"Authorization": "Token abc"})) == "NO_TOKEN"


def test_valid_access_token(client, raw_db):
    uid = add_user(raw_db, role="ews")
    r = client.get("/api/v1/scada/me", headers=bearer(uid))
    assert r.status_code == 200
    assert r.json() == {"id": uid, "name": "Test", "role": "ews", "canAccessScada": True}
    assert r.headers["cache-control"] == "no-store"


def test_token_rejections(client, raw_db):
    uid = add_user(raw_db)
    cases = {
        "TOKEN_EXPIRED": bearer(uid, exp_in=-10),
        "INVALID_TOKEN": bearer(uid, secret="wrong-secret-wrong-secret-wrong-secret"),
    }
    for want, headers in cases.items():
        r = client.get("/api/v1/scada/me", headers=headers)
        assert r.status_code == 401 and code(r) == want, want
    for kw in ({"type_": "refresh", "aud": "spaceiot:refresh"}, {"type_": "totp_challenge", "aud": "spaceiot:totp"}, {"type_": "refresh"}):
        r = client.get("/api/v1/scada/me", headers=bearer(uid, **kw))
        assert r.status_code == 401 and code(r) == "INVALID_TOKEN_TYPE", kw
    r = client.get("/api/v1/scada/me", headers=bearer(uid, iss="someone-else"))
    assert code(r) == "INVALID_TOKEN"
    r = client.get("/api/v1/scada/me", headers=bearer("not-an-object-id"))
    assert code(r) == "INVALID_TOKEN"


def test_alg_none_and_legacy_tokens_refused(client, raw_db):
    import jwt as pyjwt
    uid = add_user(raw_db)
    none_tok = pyjwt.encode({"_id": uid, "type": "access", "iss": "spaceiot-api", "aud": "spaceiot:access", "exp": 9999999999}, key=None, algorithm="none")
    assert client.get("/api/v1/scada/me", headers={"Authorization": f"Bearer {none_tok}"}).status_code == 401
    from conftest import TEST_SECRET
    legacy = pyjwt.encode({"_id": uid, "exp": 9999999999}, TEST_SECRET, algorithm="HS256")   # no type/iss/aud
    assert client.get("/api/v1/scada/me", headers={"Authorization": f"Bearer {legacy}"}).status_code == 401


def test_account_checks_match_core(client, raw_db):
    missing = str(ObjectId())
    assert code(client.get("/api/v1/scada/me", headers=bearer(missing))) == "USER_NOT_FOUND"
    disabled = add_user(raw_db, isActive=False)
    r = client.get("/api/v1/scada/me", headers=bearer(disabled))
    assert r.status_code == 403 and code(r) == "ACCOUNT_DISABLED"
    unverified = add_user(raw_db, authProvider="local", isEmailVerified=False, createdAt=datetime(2026, 6, 1, tzinfo=timezone.utc))
    assert code(client.get("/api/v1/scada/me", headers=bearer(unverified))) == "EMAIL_NOT_VERIFIED"
    older_local = add_user(raw_db, authProvider="local", isEmailVerified=False, createdAt=datetime(2026, 1, 1, tzinfo=timezone.utc))
    assert client.get("/api/v1/scada/me", headers=bearer(older_local)).status_code == 200


def test_user_secrets_are_never_loaded(db, raw_db):
    from scada_engine.auth import load_user
    uid = add_user(raw_db)
    u = load_user(db, uid)
    for secret_field in ("password", "refreshTokens", "twoFactorSecret", "email"):
        assert secret_field not in u.doc


def test_scada_page_gate(client, raw_db):
    no_scada = add_user(raw_db, role="survey")   # default pages: dashboard, tickets
    r = client.get("/api/v1/scada/info", headers=bearer(no_scada))
    assert r.status_code == 403 and code(r) == "PAGE_FORBIDDEN"
    granted = add_user(raw_db, role="survey", permissions=["dashboard", "scada"])
    assert client.get("/api/v1/scada/info", headers=bearer(granted)).status_code == 200
    admin = add_user(raw_db, role="admin", permissions=["dashboard", "reports"])   # admin bypass in 'super' mode
    assert client.get("/api/v1/scada/info", headers=bearer(admin)).status_code == 200
    legacy_admin = add_user(raw_db, role="admin", permissions=["dashboard"])   # legacy list -> role defaults
    raw_db.systemconfigs.insert_one({"mode": "team", "adminAccessMode": "rbac"})
    assert client.get("/api/v1/scada/info", headers=bearer(admin)).status_code == 403
    assert client.get("/api/v1/scada/info", headers=bearer(legacy_admin)).status_code == 200


def test_info_says_control_is_disabled(client, raw_db):
    uid = add_user(raw_db, role="ews")
    body = client.get("/api/v1/scada/info", headers=bearer(uid)).json()
    assert body["controlEnabled"] is False and "scada_projects" in body["ownedCollections"]


def test_internal_token(client, settings, db):
    assert client.get("/api/v1/scada/internal/ping").status_code == 401
    assert client.get("/api/v1/scada/internal/ping", headers={"X-Internal-Token": "wrong"}).status_code == 401
    assert client.get("/api/v1/scada/internal/ping", headers={"X-Internal-Token": TEST_INTERNAL}).status_code == 200
    # A user's access token is not a service token.
    assert client.get("/api/v1/scada/internal/ping", headers={"Authorization": f"Bearer {make_token(str(ObjectId()))}"}).status_code == 401


def test_unconfigured_secrets_fail_closed(settings, db, raw_db):
    from fastapi.testclient import TestClient
    from scada_engine.main import create_app
    s = settings.model_copy(update={"SPACEIOT_JWT_SECRET": "", "SPACEIOT_INTERNAL_SERVICE_TOKEN": ""})
    uid = add_user(raw_db)
    with TestClient(create_app(s, db)) as c:
        assert c.get("/api/v1/scada/me", headers=bearer(uid)).status_code == 503
        assert c.get("/api/v1/scada/internal/ping", headers={"X-Internal-Token": ""}).status_code == 503
