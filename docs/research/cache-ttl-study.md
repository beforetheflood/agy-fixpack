# Prefix-Cache TTL Study & Closed-Loop Keepalive Design

## 1. Empirical Local Cache-Survival Histogram

Using `agy-fixpack doctor` (read-only analysis of local `transcript_full.jsonl` step timestamps and `cache_read_tokens / input_tokens`), we measured prefix-cache survival across **48 real session transcripts** and **742 consecutive step transitions**:

| Idle Gap Between Steps | Transitions | Survived | Observed Survival Rate |
| :--- | :---: | :---: | :---: |
| **`< 60s`** | 579 | 558 | **96.4%** |
| **`60–180s`** | 102 | 98 | **96.1%** |
| **`180–300s`** | 24 | 19 | **79.2%** |
| **`300–600s`** | 22 | 16 | **72.7%** |
| **`> 600s`** | 15 | 5 | **33.3%** |
| **Overall** | **742** | **696** | **93.8%** |

### Key Observations
1. **Under 3 minutes (`< 180s`), cache survival stays above 96%.**
2. **Between `180s` and `300s`, survival drops sharply from `96.1%` to `79.2%`, and past `600s` falls to `33.3%`.**
3. **Model-specific cache economics**:
   - **Gemini 4** offers a ~95% cached-read discount with a ~`2,050`-token tail recomputation overhead per request; warming every **195s** (~3m15s) keeps sessions safely inside the high-survival window while keeping ROI positive above **120k** tokens.
   - **Claude** uses a 5-minute (`300s`) TTL with a ~90% cached-read discount; warming at **270s** (4m30s) precedes the 5-minute cliff cleanly.
   - **Pre-Gemini-4 models (`gemini-2*`, `gemini-3*`)** are skipped automatically.

---

## 2. Critical Design Rules Discovered During Testing

1. **Never downgrade model or reasoning effort on a keepalive ping**: Switching models or thinking depth changes the request prefix/routing and invalidates the prefix cache 100% of the time. Keepalive heartbeats always run on the active session's current model.
2. **Anchor to server request timestamps, not UI timers**: The first ping in an idle stretch anchors directly to the latest `PLANNER_RESPONSE.created_at` timestamp (when fresh within 30 minutes), avoiding missed TTL deadlines after long tool runs or daemon restarts.
3. **Never skip keepalive just because a real turn had low cache hit rate**: Reading large new files naturally drops a turn's `cacheHitRate` while warming a brand-new prefix that keepalive should preserve.
4. **Ignore self-ping `working` flickers**: Brief `working` states within 45 seconds of a keepalive ping are attributed to the heartbeat's `OK` reply so idle counters and backoff state are not reset accidentally.

---

## 3. Closed-Loop Adaptive State Machine

```mermaid
stateDiagram-v2
    [*] --> DefaultCadence: "Idle & >= 120k tokens<br/>(Gemini 4: 195s | Claude: 270s)"
    DefaultCadence --> DefaultCadence: "Ping cache hit >= 50%"
    DefaultCadence --> Downgraded120s: "Ping cache miss < 50%"
    Downgraded120s --> Downgraded120s: "Ping cache hit >= 50%"
    Downgraded120s --> AbortedCold: "120s ping misses < 50%"
    AbortedCold --> DefaultCadence: "Next real user/agent turn"
    Downgraded120s --> DefaultCadence: "Next real user/agent turn"
```

- **Hit (`>= 50%`)**: Keep current interval (`195s` / `270s` or `120s`).
- **Default-interval miss (`< 50%`)**: Downgrade and hold **`120s`** for the remainder of the idle stretch.
- **Already-downgraded (`120s`) miss (`< 50%`)**: Set `abortedByCold120s` and stop remaining pings for the current idle stretch so cold prefixes do not waste tokens.
- **Next real user/agent turn**: Resets ping counters (`maxPingsPerIdle = 5`) and restores the default cadence (`195s` / `270s`).
