# Network mismatch detection for wallet-connected actions

Source: `core/network/mismatch.ts` (#588). Tests: `core/network/__tests__/mismatch.test.ts`.

`checkWalletNetwork({ selected, wallet, action })` compares the network chosen in Utix with the one the connected wallet reports, before the action runs.

| Result | Meaning |
|---|---|
| `match` | Same network. Go ahead. |
| `mismatch` | Utix and the wallet are on different networks. `blocked` is `true` for `sign` and `submit`, `false` for `read`. |
| `unknown` | No wallet (`wallet_not_connected`) or its network cannot be identified (`wallet_network_unknown`). Blocked for `sign` and `submit`. |

The wallet report is a network name (`TESTNET`, `PUBLIC`, `mainnet`) and/or a passphrase. If both are given they must agree.

## Edge cases

- **Futurenet, standalone or any other network** is "unknown", never treated as testnet.
- **Name and passphrase disagree** is "unknown": neither is trusted.
- **Unknown selected network** (a caller bug) blocks everything.
- **Read-only actions** are never blocked, only warned about, so inspecting an account stays possible.

## Recovery

The check holds no state. After the user switches the wallet or the app, call it again; there is nothing to reset or roll back. Callers should re-check immediately before signing, not only when the wallet connects, because the user can switch networks in the wallet at any time.

## Not covered

Calling this from the connect and sign UI, and the other issues in this batch (#584, #585, #586), are not part of this change. Existing exports in `core/network` are unchanged.
