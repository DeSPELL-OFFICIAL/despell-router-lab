#!/usr/bin/env bash
# Settlement network BestExecutionEscrow: HSP pays route fees into it, the relay's registrar opens orders, and the
# buyer's verdict settles them. Run it after HSP QA allows the relay, with the network and token that HSP's
# get_chain_config names (the relay's /v1/chain-config shows them). A person runs this.
#
#   hsk/contracts/scripts/run-deploy-settlement.sh --registrar <relay registrar address> --check-only
#   hsk/contracts/scripts/run-deploy-settlement.sh --registrar <relay registrar address> --account <keystore name>
#   options: --rpc-url <url>    default $HSK_SETTLEMENT_RPC_URL or https://ethereum-sepolia-rpc.publicnode.com
#            --chain-id <id>    default $HSK_SETTLEMENT_CHAIN_ID or 11155111 (Ethereum Sepolia, the HSP guide's default)
#            --token <address>  default Circle test USDC on Sepolia 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238
#
# After deploying: set HSK_SETTLEMENT_ESCROW (app) and the relay's escrow setting to the printed address.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/deploy-common.sh

CHAIN=${HSK_SETTLEMENT_CHAIN_ID:-11155111}
RPC=${HSK_SETTLEMENT_RPC_URL:-https://ethereum-sepolia-rpc.publicnode.com}
TOKEN=0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238
REGISTRAR=""
parse_wallet_args "$@"
[ -n "$REGISTRAR" ] || { echo "--registrar <relay registrar address> is required (HSP payments are registered by it)"; exit 1; }
[ "$REGISTRAR" != "0x0000000000000000000000000000000000000000" ] || { echo "the settlement escrow needs a registrar"; exit 1; }
deploy_escrow "$CHAIN" "$RPC" "$TOKEN" "$REGISTRAR" "$MODE" "${WALLET[@]+"${WALLET[@]}"}"
