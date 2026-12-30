//! Actor state machine tests: backoff, retry budget and link-lost attribution.

use super::*;

/// Section 9.3 backoff curve: attempt N waits `base * 2^(N-1)` — the
/// delays grow exponentially, and the exponent is clamped so even an
/// absurd attempt number stays a finite, non-overflowing wait.
#[test]
fn auto_retry_backoff_grows_exponentially_and_saturates() {
    let base = Duration::from_millis(500);
    assert_eq!(auto_retry_delay(1, base), Duration::from_millis(500));
    assert_eq!(auto_retry_delay(2, base), Duration::from_millis(1000));
    assert_eq!(auto_retry_delay(3, base), Duration::from_millis(2000));
    assert_eq!(auto_retry_delay(4, base), Duration::from_millis(4000));

    // Attempt 0 cannot happen (the counter starts at 1) but must not
    // underflow: it behaves like attempt 1.
    assert_eq!(auto_retry_delay(0, base), base);

    // Clamped exponent: a huge attempt count stays finite (no panic, no
    // u32 shift overflow) and never grows past the clamped factor.
    let clamped = base.saturating_mul(1u32 << 16);
    assert_eq!(auto_retry_delay(64, base), clamped);
    assert_eq!(auto_retry_delay(u32::MAX, base), clamped);
    assert!(clamped.as_secs() > 0);
}

/// Section 9.3 defaults: a few attempts with a sub-second base delay, so
/// an adapter restart heals in seconds rather than hammering a crashing
/// child. `0` is the documented "auto-retry off" value.
#[test]
fn bridge_config_defaults_bound_the_auto_retry() {
    let config = BridgeConfig::new(BridgeMode::Live, "/tmp/ws");
    assert_eq!(config.max_auto_retries, 3);
    assert_eq!(config.retry_backoff, Duration::from_millis(500));
    let tuned = config.with_auto_retry(0, Duration::from_millis(50));
    assert_eq!(tuned.max_auto_retries, 0, "0 disables auto-retry");
    assert_eq!(tuned.retry_backoff, Duration::from_millis(50));
}

/// A death notice is only honored for the session it came from: a notice
/// that a torn-down connection left in flight (its pump had already sent
/// it while a fresh connect was in progress) must never tear down the
/// session that replaced it, and a notice with no live session is a no-op.
#[test]
fn link_lost_notice_only_applies_to_the_session_it_came_from() {
    assert!(link_lost_applies(7, 7, true), "the current session's death");
    assert!(
        !link_lost_applies(6, 7, true),
        "a notice from a replaced session is stale"
    );
    assert!(
        !link_lost_applies(7, 7, false),
        "no live session to tear down"
    );
    assert!(!link_lost_applies(6, 7, false));
}

/// Section 9.3, the state machine without a child process: every attempt
/// is announced as a `reconnecting` connection event carrying a STRING
/// detail (attempt number + exponentially growing delay), the budget is
/// spent exactly once, and the attempt after it settles on `disconnected`
/// naming the exhaustion.
#[tokio::test]
async fn auto_retry_spends_its_budget_then_reports_exhaustion() {
    let sink = RecordingSink::new();
    let (mut actor, public) =
        test_actor(BridgeMode::Live, 2, Duration::from_millis(50), sink.clone());

    // Attempts already spent: 0 → arm attempt 1, 1 → arm attempt 2,
    // 2 (the budget) → give up.
    for (spent, expected_fragment) in [
        (0u32, "auto-retry 1/2 in 50 ms"),
        (1u32, "auto-retry 2/2 in 100 ms"),
    ] {
        actor.auto_retry_attempt = spent;
        actor.auto_retry_or_exhaust("backend closed stdout (EOF)");
        let payload = sink
            .payloads(EVENT_CONNECTION)
            .pop()
            .expect("a retry announcement");
        assert_eq!(payload["state"], json!(connection::RECONNECTING));
        let detail = payload["detail"].as_str().expect("detail is a string");
        assert!(
            detail.starts_with(expected_fragment),
            "expected delay/attempt in {detail:?}"
        );
        assert!(detail.contains("backend closed stdout (EOF)"));
        assert_eq!(
            public.read().unwrap().connection.state,
            connection::RECONNECTING
        );
    }
    assert!(
        actor.retry_timer.is_some(),
        "each armed attempt owns exactly one timer"
    );

    actor.auto_retry_attempt = 2;
    actor.auto_retry_or_exhaust("spawn failed: handshake failed: EOF");
    let payload = sink
        .payloads(EVENT_CONNECTION)
        .pop()
        .expect("an exhaustion announcement");
    assert_eq!(payload["state"], json!(connection::DISCONNECTED));
    let detail = payload["detail"].as_str().expect("detail is a string");
    assert!(
        detail.contains("auto-retry exhausted after 2 attempt(s)"),
        "got {detail:?}"
    );
    assert!(detail.contains("handshake failed: EOF"), "got {detail:?}");
    assert_eq!(actor.auto_retry_attempt, 0, "the budget restarts clean");
    assert_eq!(
        actor.generation, 2,
        "each armed attempt bumps the generation"
    );

    // `0` disables the bounded retry entirely: the link-lost state stays
    // exactly as the caller reported it.
    let (mut disabled, disabled_public) = test_actor(
        BridgeMode::Live,
        0,
        Duration::from_millis(50),
        RecordingSink::new(),
    );
    disabled.set_connection(connection::DISCONNECTED, Some("dead".to_owned()));
    disabled.auto_retry_or_exhaust("backend closed stdout (EOF)");
    assert!(disabled.retry_timer.is_none(), "no timer may be armed");
    assert_eq!(
        disabled_public.read().unwrap().connection.state,
        connection::DISCONNECTED
    );
    assert_eq!(
        disabled_public.read().unwrap().connection.detail.as_deref(),
        Some("dead")
    );
}
