# RepoLens

A Chrome side-panel extension that helps developers explore the files likely affected by a proposed repository change.

## Current MVP progress

All eight MVP phases are complete. RepoLens detects public GitHub repositories, fetches and analyzes source files, renders an interactive dependency map, produces local graph-grounded impact reports, and can optionally use a server-side Gemma proxy for richer analysis.

## Load the extension in Chrome

1. With Node.js 22.15 or later, run `npm ci` and `npm run build`.
2. Open `chrome://extensions`, enable **Developer mode**, then choose **Load unpacked**.
3. Select this project's `dist` directory.
4. Visit a public GitHub repository and click the RepoLens toolbar icon. To explore the sample project, turn on **Demo** in the side panel.

## Optional AI proxy (Vercel)

Leave the proxy URL blank to run local impact analysis on real repositories. To enable AI analysis, deploy the proxy on Vercel and configure the server-side variables in [.env.example](.env.example).

1. Import the repository into Vercel. The `api/impact.ts` function serves `/api/impact`.
2. Set `GEMMA_API_URL` and `GEMMA_API_KEY` for an OpenAI-compatible Gemma endpoint. Set `GEMMA_MODEL` if your provider uses a different model name.
3. Set `ALLOWED_ORIGIN` to `chrome-extension://<extension-id>`, using the ID from `chrome://extensions`. Set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` from an Upstash Redis database.
4. Deploy, enter `https://your-deployment.vercel.app/api/impact` in **Options**, and save. Grant access to the HTTPS endpoint when prompted during analysis.

The proxy accepts JSON bodies up to 64 KiB and uses Redis to enforce limits of 30 requests per client and 300 across the deployment environment per 60-second window. Production requests fail closed if origin or Redis configuration is missing or Redis is unavailable. The origin allowlist restricts browser requests. The shared rate limit also applies to direct HTTP callers.

The extension sends up to 10 ranked file summaries with dependency paths among those files. The proxy validates all response fields, allows only supplied file paths, and retries unusable model output once. The side panel labels the result **Local analysis**, **AI analysis**, **AI fallback**, or **Demo analysis**.

## Automated checks

Run `npm run type-check`, `npm test`, and `npm run build`. GitHub Actions runs all three on pushes and pull requests.

## End-to-end manual test

1. Open a small public TypeScript or JavaScript repository on GitHub.
2. Open RepoLens with Demo Mode off. The status indicator should progress from GitHub discovery through file fetching and finish with the file count. Cancel a fetch and retry it. Open the repository again to check the cached file count.
3. Enter a concrete request such as “add authorization middleware” and select **Analyze Impact**. If the optional proxy is configured, the same action may return **AI analysis**.
4. Confirm the result contains only files that exist in the Dependency Map and ranks path, export, summary, and graph-neighbor evidence. Disconnect the proxy or provide an invalid response to confirm **AI fallback** works.
5. Open the **Dependency Map** tab after the fetch completes. It should show the repository's real source files and their local import relationships; zoom, pan, and use the minimap to explore it.
6. Filter the map by a filename or directory fragment, then clear the filter to restore the full graph.
7. Click a node (or focus it and press Enter) to open its exact commit-pinned GitHub file in a new tab.
8. Check that extensionless imports, directory `index` imports, `.js` references to TypeScript source, `require()`, dynamic imports, inherited `tsconfig.json` aliases, and workspace package exports resolve when their targets are in the analyzed files.
9. Check that only TypeScript and JavaScript source files are counted, including JSX and explicit CommonJS and ESM extensions. Confirm dependencies, build output, declarations, minified files, lockfiles, and files over 200 KiB are skipped.
10. Use a repository with more than 150 supported files. If its `/src` directory has 150 or fewer supported files, select **Analyze /src instead**.
11. Try an unavailable/private repository or disconnect from the network. RepoLens should explain the failure and offer a retry. Switch between two GitHub tabs during a fetch and check that the panel displays only the active repository.

## Notes

- GitHub access tokens are optional and stored in `chrome.storage.local`; use the Options page to configure one. Never include a token in a remote URL or source file.
- Snapshots contain source paths, sizes, and derived graph summaries. The cache uses the owner, repository, default-branch commit SHA, and fetch scope. Entries expire after 24 hours. The cache holds up to 12 snapshots and 4 MiB.

## Known limitations

- Public GitHub repositories only; private repositories and local folders are out of scope.
- Analysis is limited to 150 source files at up to 200 KiB each and 80 resolution metadata files at up to 64 KiB each. Large repositories can be scoped to `/src` when it fits.
- The TypeScript resolver uses files from the selected snapshot and local configuration. Runtime-computed imports, custom bundler plugins, and generated files outside the snapshot remain unresolved.
- The AI proxy accepts an OpenAI-compatible Gemma endpoint; provider-specific authentication or payload conventions may need a small adapter in `api/impact.ts`.
