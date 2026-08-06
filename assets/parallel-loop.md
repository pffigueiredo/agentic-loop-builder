# Parallel checks

Review a diff along two independent axes at once, then merge and commit.

```mermaid
flowchart TD
    subgraph checks [run in parallel]
        review["review"]
        effect["effect"]
    end
    review -->|review.md| apply["apply"]
    effect -->|effect.md| apply
    apply -->|done.md| done["done"]
```

## Prompts

### review
Review the diff for correctness.

### effect
Check for unintended side-effects.

### apply
Merge both findings, then commit.
