FROM node:lts AS builder

# Set the working directory inside the container
WORKDIR /app

# Node 26 images no longer bundle the Yarn Classic CLI used below.
RUN npm install --global --ignore-scripts yarn@1.22.22 && \
    test "$(yarn --version)" = "1.22.22"

RUN apt-get update && \
    apt-get install -y build-essential python3

# Copy the package.json and package-lock.json files for both apps
COPY apps/api/package*.json ./apps/api/
COPY apps/client/package*.json ./apps/client/
COPY ./ecosystem.config.js ./ecosystem.config.js

RUN npm i -g prisma
RUN npm i -g typescript@latest -g --force 

# Copy the source code for both apps
COPY apps/api ./apps/api
COPY apps/client ./apps/client

RUN cd apps/api && npm install --production
RUN cd apps/api && npm i --save-dev @types/node && npm run build

RUN cd apps/client && yarn install --production --ignore-scripts --prefer-offline --network-timeout 1000000
RUN cd apps/client && yarn add --dev typescript@5.4 @types/node@17.0.4 --network-timeout 1000000
RUN cd apps/client && yarn build

FROM node:lts-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS runner

# Install PM2 globally (needs root)
RUN npm install -g pm2

# Don't run production as root. PM2 needs a writable $HOME (it keeps its
# daemon state/logs in ~/.pm2), so give prod a real home directory.
RUN addgroup --system --gid 1001 prod \
    && adduser --system --uid 1001 --ingroup prod --home /home/prod prod \
    && chown -R prod:prod /home/prod
ENV HOME=/home/prod

COPY --from=builder --chown=prod:prod /app/apps/api/ ./apps/api/
COPY --from=builder --chown=prod:prod /app/apps/client/.next/standalone ./apps/client
COPY --from=builder --chown=prod:prod /app/apps/client/.next/static ./apps/client/.next/static
COPY --from=builder --chown=prod:prod /app/apps/client/public ./apps/client/public
COPY --from=builder --chown=prod:prod /app/ecosystem.config.js ./ecosystem.config.js
USER prod

# Expose the ports for both apps
EXPOSE 3000 5003

# Start both apps using PM2
CMD ["pm2-runtime", "ecosystem.config.js"]

