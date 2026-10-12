# Staging image for admin-api and admin-worker (one image, two commands).
#
# Dependencies are NOT installed here. The NAS's Docker has no buildx, so a
# BuildKit secret mount is unavailable, and installing @platform/* from the
# private registry inside a build step would bake the registry token into a
# layer. deploy.sh therefore installs and builds in a throwaway container with
# the token mounted read-only, and this file only copies the finished tree.
FROM node:20-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY . .
