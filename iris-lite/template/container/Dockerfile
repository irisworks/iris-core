FROM node:24.20.0-trixie-slim

RUN apt-get update \
	&& apt-get install -y --no-install-recommends bash ca-certificates curl git python3 \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /workspace

CMD ["sleep", "infinity"]
