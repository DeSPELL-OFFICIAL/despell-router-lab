#!/usr/bin/env bash
# HashKey Chain (177) BestExecutionEscrow: records each verdict and its TCA (record), and takes direct USDT payments.
# A person runs this; the deploy costs a little HSK gas on mainnet.
#
#   hsk/contracts/scripts/run-deploy-177.sh --check-only                       # checks and a dry run, sends nothing
#   hsk/contracts/scripts/run-deploy-177.sh --account <keystore name>          # deploys (asks "yes" first)
#   options: --registrar <address>  the relay's registrar, which may also record (default none: buyers record)
#            --rpc-url <url>        default $HSK_177_RPC_URL or https://mainnet.hsk.xyz
#
# The key stays in your Foundry keystore (cast wallet import <name> --interactive) or a hardware wallet (--ledger).
# After deploying: set HSK_177_ESCROW to the printed address.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/deploy-common.sh

CHAIN=177
RPC=${HSK_177_RPC_URL:-https://mainnet.hsk.xyz}
TOKEN=0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029 # HashKey Chain USDT
REGISTRAR=0x0000000000000000000000000000000000000000
parse_wallet_args "$@"
# This script is for HashKey Chain only: no other chain id, no other token.
[ "$CHAIN" = "177" ] || { echo "run-deploy-177.sh deploys on chain 177 only; use run-deploy-settlement.sh for another chain"; exit 1; }
[ "$TOKEN" = "0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029" ] || { echo "on 177 the token is USDT only"; exit 1; }
deploy_escrow "$CHAIN" "$RPC" "$TOKEN" "$REGISTRAR" "$MODE" "${WALLET[@]+"${WALLET[@]}"}"
