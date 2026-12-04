FROM node:22-alpine

WORKDIR /app
COPY server.mjs /app/server.mjs

ENV MCP_BSL_LINT_HOST=0.0.0.0
ENV MCP_BSL_LINT_PORT=8787
ENV GT_1C_LINT_BIN=/opt/gt-tools/gt-1c-lint
ENV BSL_ANALYZER_BIN=/opt/gt-tools/bsl-analyzer

EXPOSE 8787

USER node
CMD ["node", "/app/server.mjs"]
