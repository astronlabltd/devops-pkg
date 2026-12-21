FROM ubuntu:24.04
ARG RUNNER_VERSION
ARG RUNNER_SHA
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl ffmpeg git gnupg jq python3 python3-venv unzip zip xz-utils libglu1-mesa
RUN useradd -m runner \
 && mkdir -p /opt/runner /cache/tools /cache/android /cache/gradle /cache/pub \
 && cd /opt/runner \
 && curl -fsSLo r.tgz "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz" \
 && echo "${RUNNER_SHA}  r.tgz" | sha256sum -c - \
 && tar xzf r.tgz && rm r.tgz && ./bin/installdependencies.sh \
 && chown -R runner:runner /opt/runner /cache
ENV RUNNER_TOOL_CACHE=/cache/tools AGENT_TOOLSDIRECTORY=/cache/tools \
    ANDROID_HOME=/cache/android ANDROID_SDK_ROOT=/cache/android \
    GRADLE_USER_HOME=/cache/gradle PUB_CACHE=/cache/pub
USER runner
WORKDIR /opt/runner
