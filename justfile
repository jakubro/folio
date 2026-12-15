# Folio development tasks

set allow-duplicate-variables
set allow-duplicate-recipes

NAME := "folio"

import 'harness/node.just'

[private]
check-extra: build

[private]
build-e2e: build

# Build the documentation site from docs/ into site/dist/, failing on any broken link
[working-directory('site')]
site:
    npm ci 2>&1 | {{ WARNINGS }} | tee /tmp/{{ NAME }}--site.log
    npm run build 2>&1 | {{ WARNINGS }} | tee -a /tmp/{{ NAME }}--site.log

# Serve the documentation site with live reload; `just preview 0.0.0.0` to reach it from outside
[working-directory('site')]
preview HOST="127.0.0.1" PORT="4321":
    npm ci
    npm run dev -- --host {{ HOST }} --port {{ PORT }}

# Build the package into dist/
build:
    node build.mjs 2>&1 | {{ WARNINGS }} | tee /tmp/{{ NAME }}--build.log
