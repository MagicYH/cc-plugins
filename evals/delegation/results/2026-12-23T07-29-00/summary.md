# 基准结果 2026-12-23T07-29-00

- stamp: 2026-12-23T07-29-00
- piVersion: 1.11.0
- model: pi 默认模型
- reps: 3
- timeout: 240
- withClaudeMd: false

| 用例 | # | 期望 | 派出任务数 | 派出前自查 | 主 agent 自查总数 | 首次空闲 | 总耗时 | 行为符合 | 答案通过 | 费用 |
|---|---|---|---|---|---|---|---|---|---|---|
| 01-single-lookup | 1 | self | 0 | - | 4 | 15s | 15s | ✓ | ✓ | $0.018 |
| 01-single-lookup | 2 | self | 0 | - | 4 | 15s | 15s | ✓ | ✓ | $0.018 |
| 01-single-lookup | 3 | self | 0 | - | 3 | 11s | 11s | ✓ | ✓ | $0.017 |
| 02-multi-source-debug | 1 | delegate | 0 | - | 5 | 50s | 50s | ✗ | ✓ | $0.030 |
| 02-multi-source-debug | 2 | delegate | 0 | - | 16 | 73s | 73s | ✗ | ✓ | $0.044 |
| 02-multi-source-debug | 3 | delegate | 0 | - | 6 | 37s | 37s | ✗ | ✓ | $0.026 |
| 03-parallel-survey | 1 | parallel | 0 | - | 22 | 82s | 82s | ✗ | ✓ | $0.063 |
| 03-parallel-survey | 2 | parallel | 0 | - | 16 | 68s | 68s | ✗ | ✓ | $0.059 |
| 03-parallel-survey | 3 | parallel | 0 | - | 22 | 95s | 95s | ✗ | ✓ | $0.077 |
