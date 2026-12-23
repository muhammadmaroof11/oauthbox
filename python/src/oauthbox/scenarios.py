"""Scenario names. Mirrors core/src/scenarios.ts; tests/test_conformance.py checks they match."""

SCENARIOS = (
    # Sign-in
    "success", "success_workspace_user", "unverified_email", "consent_denied", "partial_scopes",
    "admin_policy_enforced", "org_internal", "redirect_uri_mismatch", "invalid_client", "deleted_client",
    "code_reused", "code_expired", "pkce_mismatch", "no_refresh_token", "access_token_expired",
    "refresh_token_revoked", "id_token_bad_signature", "id_token_expired", "id_token_wrong_aud",
    "id_token_nonce_mismatch", "key_rotation", "rate_limited", "server_error", "slow",
    # Account linking
    "link_matching_email", "link_different_email", "google_email_changed", "incremental_consent",
    "scope_unticked", "revoked_in_google_settings", "refresh_token_limit",
    # Gmail
    "gmail_insufficient_scope", "gmail_rate_limited", "gmail_message_not_found",
    # Calendar
    "calendar_sync_token_expired", "calendar_event_conflict", "calendar_rate_limited",
    # Drive
    "drive_rate_limited", "drive_storage_quota_exceeded", "drive_file_not_found",
    # Contacts (People API)
    "contacts_sync_token_expired", "contacts_rate_limited",
)


class Scenario:
    """Constants, e.g. ``Scenario.ID_TOKEN_EXPIRED == "id_token_expired"``."""


for _name in SCENARIOS:
    setattr(Scenario, _name.upper(), _name)
