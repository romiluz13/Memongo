#!/bin/bash
# Memongo Atlas Local Quick Start
# One command to start the canonical Memongo MongoDB stack
#
# Usage:
#   VOYAGE_API_KEY=al-your-atlas-model-api-key ./docker/mongodb/start-preview.sh  # Start
#   ./docker/mongodb/start-preview.sh stop          # Stop
#   ./docker/mongodb/start-preview.sh clean         # Stop + delete data

set -e
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/../docker-compose.yml"

GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

case "${1:-start}" in
  start|up)
    echo -e "${GREEN}Starting Memongo Atlas Local stack...${NC}"
    docker compose -f "$COMPOSE_FILE" up -d

    echo ""
    echo "Waiting for healthcheck..."
    # Wait for container to be healthy (up to 90s)
    TIMEOUT=90
    ELAPSED=0
    while [ $ELAPSED -lt $TIMEOUT ]; do
      STATUS=$(docker inspect --format='{{.State.Health.Status}}' memongo-preview 2>/dev/null || echo "missing")
      if [ "$STATUS" = "healthy" ]; then
        break
      fi
      sleep 3
      ELAPSED=$((ELAPSED + 3))
      echo "  Status: $STATUS ($ELAPSED/${TIMEOUT}s)"
    done

    if [ "$STATUS" = "healthy" ]; then
      echo ""
      echo -e "${GREEN}Memongo MongoDB is ready.${NC}"
      echo ""
      echo "Connection string: mongodb://localhost:${MONGODB_PORT:-27017}/?directConnection=true"
      echo ""
      echo "Features:"
      echo "  + mongod + mongot (single container)"
      echo "  + Atlas Search + Vector Search"
      echo "  + ACID transactions (replica set)"
      echo "  + Change streams"
      if [ -n "${VOYAGE_API_KEY:-}" ]; then
        if [[ "${VOYAGE_API_KEY}" == al-* ]]; then
          echo -e "  + ${GREEN}Auto-embeddings enabled (Atlas Model key detected)${NC}"
        else
          echo -e "  - ${YELLOW}VOYAGE_API_KEY is set, but auto-embeddings require an Atlas Model key with the al-... prefix${NC}"
        fi
      else
        echo -e "  - ${YELLOW}No auto-embeddings: the Memongo API will not start (set VOYAGE_API_KEY=al-...)${NC}"
      fi
      echo ""
      echo "Next, from the repository root:"
      echo "  bun install && bun run build"
      echo "  export MEMONGO_MONGODB_URI=\"mongodb://127.0.0.1:${MONGODB_PORT:-27017}/?directConnection=true\""
      echo "  export MEMONGO_API_KEY=\"local-dev-secret\""
      echo "  cd apps/api && bun run dev"
    else
      echo -e "${RED}Container did not become healthy within ${TIMEOUT}s.${NC}"
      echo "Check: docker logs memongo-preview"
      exit 1
    fi
    ;;

  stop|down)
    echo "Stopping Memongo..."
    docker compose -f "$COMPOSE_FILE" down
    echo -e "${GREEN}Stopped.${NC}"
    ;;

  clean)
    echo -e "${RED}Stopping and removing ALL data...${NC}"
    read -p "Are you sure? (y/N) " -n 1 -r
    echo
    if [[ $REPLY =~ ^[Yy]$ ]]; then
      docker compose -f "$COMPOSE_FILE" down -v
      echo -e "${GREEN}All data removed.${NC}"
    else
      echo "Aborted."
    fi
    ;;

  status)
    docker compose -f "$COMPOSE_FILE" ps
    ;;

  logs)
    docker compose -f "$COMPOSE_FILE" logs -f
    ;;

  *)
    echo "Usage: $0 {start|stop|clean|status|logs}"
    exit 1
    ;;
esac
