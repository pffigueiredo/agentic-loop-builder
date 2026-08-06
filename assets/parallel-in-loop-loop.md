# Review on two axes until clean

Review a diff for correctness and side-effects at the same time, merge the two
findings, and repeat the whole review until nothing is left — up to 4 passes.

```mermaid
flowchart TD
    subgraph checks [run in parallel]
        correct["correct"]
        effect["effect"]
    end
    correct -->|correct.md| merge["merge"]
    effect -->|effect.md| merge
    merge -->|findings.md| check{"any findings left? (stop after 4)"}
    check -->|yes: findings.md| correct
    check -->|no: findings.md| done["done"]
```

## Prompts

### correct
Review the working tree for correctness bugs. Write each one, one per line, to `correct.md`.

### effect
Review the working tree for unintended side-effects. Write each one, one per line, to `effect.md`.

### merge
Read `correct.md` and `effect.md`. Address every finding by editing the working tree, then write what is still outstanding to `findings.md`.

### check
Read `findings.md`. If it lists anything still outstanding, end your reply with `yes`. If it is empty, end with `no`.
