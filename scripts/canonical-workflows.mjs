export const agentSecretCanonical = `name: AgentSecret checks
on:
  workflow_call:
    inputs:
      checks:
        type: string
        required: true
permissions:
  contents: read
env:
  HUB_REF: 'HUB'
jobs:
  checks:
    if: >-
      github.event_name == 'workflow_dispatch' ||
      (github.event_name == 'push' &&
       (github.ref == format('refs/heads/{0}', github.event.repository.default_branch) ||
        startsWith(github.ref, 'refs/tags/')))
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      id-token: write
    steps:
      - name: Require a GitHub-hosted runner
        shell: bash
        env:
          HOST: \${{ runner.environment }}
        run: |
          [[ "$HOST" == github-hosted ]] || exit 1
      - uses: actions/checkout@PIN # v0
        with:
          repository: astronlabltd/devops-pkg
          ref: \${{ env.HUB_REF }}
          path: hub
          persist-credentials: false
      - uses: actions/setup-node@PIN # v0
        with:
          node-version: '24'
      - name: Run AgentSecret status checks
        shell: bash
        env:
          CHECKS: \${{ inputs.checks }}
          GH_TOKEN: \${{ github.token }}
        run: node "$GITHUB_WORKSPACE/hub/deploy/agentsecret.mjs"
      - name: Remove AgentSecret files
        if: always() && runner.environment == 'github-hosted'
        shell: bash
        run: rm -rf -- "$RUNNER_TEMP/agentsecret"
`;

export const playCanonical = `name: Publish to Google Play
on:
  workflow_call:
    inputs:
      artifact-name:
        type: string
        required: true
      package-name:
        type: string
        required: true
      gcp-workload-identity-provider:
        type: string
        required: true
      gcp-service-account:
        type: string
        required: true
      track:
        type: string
        required: false
        default: internal
      status:
        type: string
        required: false
        default: draft
      release-notes:
        type: string
        required: false
        default: ''
      send-for-review:
        type: boolean
        required: false
        default: false

permissions:
  contents: read

env:
  HUB_REF: 'HUB'

concurrency:
  group: play-\${{ github.repository }}-\${{ inputs.package-name }}
  cancel-in-progress: false

jobs:
  publish:
    if: >-
      github.event_name == 'workflow_dispatch' ||
      (github.event_name == 'push' &&
       (github.ref == format('refs/heads/{0}', github.event.repository.default_branch) ||
        startsWith(github.ref, 'refs/tags/')))
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      id-token: write
    steps:
      - name: Require a GitHub-hosted runner
        shell: bash
        env:
          HOST: \${{ runner.environment }}
        run: |
          [[ "$HOST" == github-hosted ]] || exit 1
      - name: Check inputs
        env:
          ARTIFACT: \${{ inputs.artifact-name }}
        shell: bash
        run: |
          [[ "$ARTIFACT" =~ ^build-[0-9]+-[0-9]+$ ]] || exit 1
      - uses: actions/download-artifact@PIN # v0
        with:
          name: signed-\${{ inputs.artifact-name }}
          path: \${{ runner.temp }}/incoming
      - uses: actions/checkout@PIN # v0
        with:
          repository: astronlabltd/devops-pkg
          ref: \${{ env.HUB_REF }}
          path: hub
          persist-credentials: false
      - uses: actions/setup-node@PIN # v0
        with:
          node-version: '24'
      - name: Upload to Google Play
        shell: bash
        env:
          AAB: \${{ runner.temp }}/incoming/signed.aab
          PACKAGE: \${{ inputs.package-name }}
          TRACK: \${{ inputs.track }}
          STATUS: \${{ inputs.status }}
          NOTES: \${{ inputs.release-notes }}
          REVIEW: \${{ inputs.send-for-review && 'send' || 'hold' }}
          PROVIDER: \${{ inputs.gcp-workload-identity-provider }}
          SERVICE_ACCOUNT: \${{ inputs.gcp-service-account }}
        run: node "$GITHUB_WORKSPACE/hub/deploy/play.mjs"
`;

export const websiteCanonical = `name: Publish static website
on:
  workflow_call:
    inputs:
      mode:
        type: string
        required: true
      worker:
        type: string
        required: true
      account-id:
        type: string
        required: true
      artifact-name:
        type: string
        required: false
        default: ''
      digest:
        type: string
        required: false
        default: ''
      domain:
        type: string
        required: false
        default: ''
      compatibility-date:
        type: string
        required: false
        default: ''
      version:
        type: string
        required: false
        default: ''
      html-handling:
        type: string
        required: false
        default: auto-trailing-slash
      not-found-handling:
        type: string
        required: false
        default: none
    secrets:
      CLOUDFLARE_API_TOKEN:
        required: false
    outputs:
      version:
        value: \${{ jobs.website.outputs.version }}

permissions:
  contents: read

env:
  HUB_REF: 'HUB'

concurrency:
  group: website-\${{ github.repository }}-\${{ inputs.worker }}
  cancel-in-progress: false

jobs:
  website:
    if: >-
      (github.event_name == 'workflow_dispatch' || github.event_name == 'push') &&
      github.ref == format('refs/heads/{0}', github.event.repository.default_branch)
    runs-on: ubuntu-24.04
    outputs:
      version: \${{ steps.website.outputs.version }}
    steps:
      - name: Require a GitHub-hosted runner
        shell: bash
        env:
          HOST: \${{ runner.environment }}
        run: |
          [[ "$HOST" == github-hosted ]] || exit 1
      - uses: actions/download-artifact@PIN # v0
        if: inputs.mode != 'go-live'
        with:
          name: \${{ inputs.artifact-name }}
          path: \${{ runner.temp }}/incoming
      - uses: actions/checkout@PIN # v0
        with:
          repository: astronlabltd/devops-pkg
          ref: \${{ env.HUB_REF }}
          path: hub
          persist-credentials: false
      - uses: actions/setup-node@PIN # v0
        with:
          node-version: '24'
      - name: Install hub Wrangler
        if: inputs.mode != 'go-live'
        shell: bash
        run: npm ci --ignore-scripts --prefix "$GITHUB_WORKSPACE/hub/deploy/wrangler"
      - id: website
        shell: bash
        env:
          MODE: \${{ inputs.mode }}
          ARTIFACT: \${{ inputs.artifact-name }}
          EXPECTED: \${{ inputs.digest }}
          WORKER: \${{ inputs.worker }}
          ACCOUNT_ID: \${{ inputs.account-id }}
          DOMAIN: \${{ inputs.domain }}
          COMPATIBILITY_DATE: \${{ inputs.compatibility-date }}
          HTML_HANDLING: \${{ inputs.html-handling }}
          NOT_FOUND_HANDLING: \${{ inputs.not-found-handling }}
          VERSION: \${{ inputs.version }}
          CLOUDFLARE_API_TOKEN: \${{ inputs.mode != 'check' && secrets.CLOUDFLARE_API_TOKEN || '' }}
        run: node "$GITHUB_WORKSPACE/hub/deploy/website.mjs"
`;
