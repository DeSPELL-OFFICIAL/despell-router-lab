#!/usr/bin/env bash
# Shared steps of the run-deploy-*.sh scripts. Sourced, not run.
#   deploy_escrow <expected chain id> <rpc url> <token> <registrar> <mode: check|deploy> [wallet args...]
# check:  tools, chain id, token code, build, unit tests, and a dry run of the deploy (nothing is sent).
# deploy: the same, then asks "yes" and broadcasts with the wallet args (--account <keystore name> or --ledger).

deploy_escrow() {
  local chain="$1" rpc="$2" token="$3" registrar="$4" mode="$5"
  shift 5
  local wallet=("$@")

  # DeployBestExecution.s.sol signs with PRIVATE_KEY whenever it is set, which would quietly override --account or
  # --ledger. These scripts are for a keystore or hardware wallet; a PRIVATE_KEY run goes through with-key.mjs.
  if [ -n "${PRIVATE_KEY:-}" ]; then
    echo "PRIVATE_KEY is set in this shell: unset it, or run DeployBestExecution.s.sol through reactive/scripts/with-key.mjs"
    return 1
  fi

  for tool in forge cast; do
    command -v "$tool" > /dev/null || { echo "missing $tool (install Foundry)"; return 1; }
  done
  [ -d lib/openzeppelin-contracts ] || ./scripts/install-deps.sh

  local got
  got=$(cast chain-id --rpc-url "$rpc")
  [ "$got" = "$chain" ] || { echo "RPC $rpc is chain $got, expected $chain"; return 1; }
  [ "$(cast code "$token" --rpc-url "$rpc")" != "0x" ] || { echo "token $token has no code on chain $chain"; return 1; }
  cast to-check-sum-address "$registrar" > /dev/null || { echo "registrar is not an address"; return 1; }
  echo "chain $chain · token $token · registrar $registrar"

  forge build --quiet
  forge test --match-contract BestExecutionEscrowTest -q > /dev/null || { echo "unit tests failed: not deploying"; return 1; }
  echo "unit tests pass"

  echo "dry run (nothing is sent):"
  local dry
  dry=$(forge script script/DeployBestExecution.s.sol --sig "run(address,address)" "$token" "$registrar" --rpc-url "$rpc" 2>&1) || {
    echo "$dry" | tail -20
    echo "dry run failed: not deploying"
    return 1
  }
  echo "$dry" | grep -E "escrow|Estimated" || true

  if [ "$mode" = "check" ]; then
    echo "check only: nothing was sent. To deploy, run again with --account <keystore name> (or --ledger)."
    return 0
  fi
  [ "${#wallet[@]}" -gt 0 ] || { echo "deploying needs --account <keystore name> or --ledger"; return 1; }
  printf 'Deploy BestExecutionEscrow on chain %s with %s? Type yes: ' "$chain" "${wallet[*]}"
  local answer
  read -r answer
  [ "$answer" = "yes" ] || { echo "stopped"; return 1; }
  forge script script/DeployBestExecution.s.sol --sig "run(address,address)" "$token" "$registrar" \
    --rpc-url "$rpc" --broadcast "${wallet[@]}"
  echo "Next: put the escrow address in the app environment and write it, with the deploy transaction, on the issue."
}

parse_wallet_args() {
  WALLET=()
  MODE=deploy
  while [ $# -gt 0 ]; do
    case "$1" in
      --check-only) MODE=check ;;
      --account) WALLET+=(--account "$2"); shift ;;
      --ledger) WALLET+=(--ledger) ;;
      --trezor) WALLET+=(--trezor) ;;
      --registrar) REGISTRAR="$2"; shift ;;
      --token) TOKEN="$2"; shift ;;
      --rpc-url) RPC="$2"; shift ;;
      --chain-id) CHAIN="$2"; shift ;;
      *) echo "unknown argument $1"; return 1 ;;
    esac
    shift
  done
}
