# Staging image for admin-api, admin-worker and admin-web (one image, three
# commands; admin-web runs `node server.js` from its prebuilt .next directory).
#
# Dependencies are NOT installed here. The NAS's Docker has no buildx, so a
# BuildKit secret mount is unavailable, and installing from a private registry
# inside a build step would bake its token into a layer. deploy.sh therefore
# installs and builds in the long-running ci-runner-claude container (via
# docker exec, token mounted read-only), and this file only copies the finished
# tree. (@platform/licensing itself is vendored, see docs/ci.md. GitHub CI does
# not use this image.)
FROM node:20-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY . .
