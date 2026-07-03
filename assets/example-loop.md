# Review until clean

Run a code review, fix what it finds, and repeat until the review is clean — capped at 5 passes.

```mermaid
flowchart TD
    review["review"] -->|findings.md| check{"any findings left? (stop after 5)"}
    check -->|yes: findings.md| fix["fix findings"]
    fix -->|changed.md| review
    check -->|no: findings.md| done["done"]
```

## Prompts

### review
Run `/skill-review` on the current working tree. Write every finding, one per line, to `findings.md`. If there are no findings, write an empty `findings.md`.

### check
Read `findings.md`. If it lists any findings, end your reply with the single word `CONTINUE`. If it is empty, end your reply with `STOP`.

### fix
Read `findings.md` and address each finding by editing the working tree. When you are done, write a one-line summary of what you changed to `changed.md`.
