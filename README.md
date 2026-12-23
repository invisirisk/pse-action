# Governance, Risk and Compliance for the Software Supply Chain

InvisiRisk provides unparalleled protection for your software supply chain by enforcing real-time security policies, inspecting bi-directional traffic, and adapting to new threats, ensuring zero-trust. Our Build Application Firewall provides continuous security for your build environment, without complex agents or limited scanners with a seamless, rapid setup for GitHub Actions and other CI/CDs.

- Agnostic, purpose-built security layer for build systems and Application Security Posture Managers
- TruSBOM™ with 100% accurate open-source manifest creation including accurate version information (DNA test for your source code’s open-source inventory).
- IR SBOM Enhance to find hidden open-source components in 3rd party application SBOMS
- IR Scorecard leverages rich content to prioritize health of your business, applications, and projects
- Software Supply Chain security beyond DAST/SAST/ASPM scanners for true pipeline ENFORCEMENT, to stop SolarWinds-type, MIME type, Typosquatting, and other modern security breaches
- Automate compliance with Security Packs and custom policies for any attestation type (NIST/CISA/Etc.)
- Implements zero trust model in build pipeline
- IR Build Application Firewall inspects traffic between build components to enforce policy in real time
- Partner Portal with customer data access, and step-by-step coaching from IR Team Members
- Network layer to ensure approved repositories, auth methods, and stop redirects of URLs, IPs, or Domains

## How it works

1. The action signs in to InvisiRisk, either with `app_token` or, when it is omitted, through GitHub OIDC.
2. It installs `pse-data-collector`. The collector version and a SHA-256 digest for each supported OS and architecture (Linux and macOS, amd64 and arm64) are pinned in `src/collector-pin.json`. The action asks the InvisiRisk download API for that exact version, downloads it, checks its SHA-256 against the pin and only then installs it to `/usr/local/bin` (using `sudo` when not running as root). If the digest does not match, the step fails and nothing is installed or run.
3. It runs `pse-data-collector run` with the configured mode, which sets up the proxy for the rest of the job. The post step runs `pse-data-collector cleanup`.

The step fails if InvisiRisk cannot be reached, if the download API answers with an error status, if the download URL is not `https`, or if `pse-data-collector run` exits with a non-zero status. On an operating system or architecture the collector does not support (for example Windows), the build continues in pass-through mode as before: a warning is shown, nothing is installed and the job runs without inspection. Otherwise, whether a build continues in pass-through mode is decided by the collector.

Maintainers update the pinned collector with `IR_TOKEN=... scripts/update-collector-pin.sh <version>` and cross-check the digests against the collector's release build before committing. The action refuses to run while the pin is unset.

Blocking InvisiRisk policy violations and /end finalization failures now fail the workflow during the action post step. Ordinary teardown issues still remain non-blocking so cleanup problems do not mask the underlying build result.

Use the `classification` action input to choose request classification: `native` (default) or `off`. The `IR_CLASSIFICATION_MODE` environment variable works too; the input wins when both are set.

PSE uses a certificate authority generated for each job, so nothing needs to be installed in advance. If your environment has the previous shared PSE certificate installed ahead of time (for example baked into a base image), set `legacy_shared_ca: 'true'` to keep using it. This option is deprecated and will be removed after a deprecation period.

For sidecar mode, use the `pse_image_tag` action input to override the tag for the fixed `invisirisk/pse-proxy` image. If you do not set it, the action passes `latest` by default.


## 

Visit https://www.invisirisk.com/ for more info. 

For support, please email support@invisirisk.com
