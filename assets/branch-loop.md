# Triage and ship

Decide whether an item is a bug or a feature, do the matching work, then ship.

```mermaid
flowchart TD
    triage{"bug or feature?"} -->|bug: triage.md| fix["fix"]
    triage -->|feat: triage.md| design["design"]
    fix -->|change.md| ship["ship"]
    design -->|change.md| ship
    ship -->|pr.md| done["done"]
```

## Prompts

### triage
Decide whether the reported item is a bug or a feature. End your reply with `bug` or `feat`.

### fix
Fix the reported bug.

### design
Design the new feature.

### ship
Commit, push, and open a PR.
