# Debug a failing request

Trace a browser error down to the failing stage and write a diagnosis. Every step
is short and chains off the last, so the whole loop runs as one warm `session`
block — CLI boot + context load is paid once instead of once per node.

```mermaid
flowchart TD
    subgraph debug [debug]
        symptom["symptom<br/><i><font color='#888'>read the browser error</font></i>"] -->|symptom.md| context["context<br/><i><font color='#888'>find session &amp; region</font></i>"]
        context -->|context.md| store{"which log store?"}
        store -->|clickhouse: context.md| clickhouse["clickhouse<br/><i><font color='#888'>service logs</font></i>"]
        store -->|lumberjack: context.md| lumberjack["lumberjack<br/><i><font color='#888'>structured logs</font></i>"]
        clickhouse -->|logs.md| map_stage["map_stage<br/><i><font color='#888'>map the failing stage</font></i>"]
        lumberjack -->|logs.md| map_stage
        map_stage -->|stage.md| conclusive{"conclusive? (stop after 3)"}
        conclusive -->|no: stage.md| map_stage
        conclusive -->|yes: stage.md| diagnose["diagnose<br/><i><font color='#888'>write the diagnosis</font></i>"]
    end
    diagnose -->|diagnosis.md| done["done"]
    classDef session fill:#fef3c7,stroke:#f59e0b,stroke-dasharray:4 4;
    class debug session
```

## Prompts

### symptom
Read the browser error the user reported. Extract the failing request's shape — the
endpoint, the HTTP status, and any error string. Write what you found to `symptom.md`.

### context
Read `symptom.md`. Resolve the request's session id and cloud region from the error
details. Write the session id, region, and a rough failure timestamp to `context.md`.

### store
Read `context.md`. If the failure timestamp is under 2 hours old, the service logs
are still hot — end your reply with `clickhouse`. Otherwise the logs have rolled to
structured storage — end your reply with `lumberjack`.

### clickhouse
Read `context.md`. Query the hot service logs for the session and region, pull the
lines around the failure, and write them to `logs.md`.

### lumberjack
Read `context.md`. Query the structured log store for the session and region, pull
the lines around the failure, and write them to `logs.md`.

### map_stage
Read `logs.md`. Map the failure to the request stage that broke (auth, routing,
handler, downstream call). Write the stage and the evidence for it to `stage.md`.

### conclusive
Read `stage.md`. If the evidence pins the failure to a single stage, end your reply
with `STOP`. If it is still ambiguous and more log context would help, end with
`CONTINUE`.

### diagnose
Read `stage.md`. Write a short diagnosis — the failing stage, the likely root cause,
and the next thing to check — to `diagnosis.md`.
