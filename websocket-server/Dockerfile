ARG BASE_IMAGE=node:26-alpine

FROM ${BASE_IMAGE} AS build

WORKDIR /tmp/websocket-server

ADD . /tmp/websocket-server

RUN npm ci && \
	npm run build

FROM ${BASE_IMAGE}

WORKDIR /app

COPY --from=build /tmp/websocket-server/dist/ /app/
COPY --from=build /tmp/websocket-server/package.json /tmp/websocket-server/package-lock.json /app/

RUN npm ci --omit=dev

CMD ["node", "index.js"]
