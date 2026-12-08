# Masquerade

Masquerade helps event teams collect photos and manage where they can be used. Attendees check in with a reference photo and choose their photo-delivery and marketing permissions. Photographers upload event photos. The processing jobs match attendees and blur unmatched faces; event managers review the results, download photos for permitted marketing channels, and release private galleries to attendees who opted in. An optional Gemini feature replaces blurred faces with generated faces.

The application runs on Google Cloud Run, with Firebase Authentication, Firestore, and Cloud Storage. The current deployment is private, so team members open it through an authenticated localhost proxy.

## Open the app — most users can stop here

If Google Cloud CLI is already installed and your account has project access, run:

```sh
gcloud auth login
gcloud run services proxy lumina-app --project mids-capstone-ajt --region us-east1 --port 8080
```

Open **[http://localhost:8080](http://localhost:8080)** and sign in through the app using your staff account. Keep the terminal open while using it. Press **Ctrl+C** when finished.

The proxy forwards requests to the deployed app using your Google credentials. The app itself still runs in Google Cloud. You do not need to clone this repository, install Node, or obtain API keys just to use it. Stopping the proxy closes your local connection; it does not stop the cloud service.

Google Cloud access and app access are separate. Your Google account needs permission to reach Cloud Run, and your Firebase account needs the correct application role and event assignment.

### First-time Google Cloud setup

Install the [Google Cloud CLI](https://docs.cloud.google.com/sdk/docs/install), open a new terminal, and run:

```sh
gcloud init
```

Sign in with the Google account that has been granted access and select **mids-capstone-ajt** as the project. Then run the proxy command above. On Windows, use `gcloud.cmd` in place of `gcloud` if your terminal requires it. These commands work from any folder.

### If you cannot connect

- **Permission denied:** ask a project administrator to check your account's Cloud Run Viewer and Cloud Run Invoker access to `lumina-app`. An application role does not grant cloud access.
- **Wrong Google account:** run `gcloud auth list` to check the active account, then `gcloud config set account YOUR_EMAIL` to select the right one.
- **Port 8080 is already in use:** use `--port 8081` and open `http://localhost:8081` instead.
- **The page opens but sign-in fails:** check the Firebase account and sign-in provider. Restarting the proxy does not change Firebase permissions.

The [proxy command reference](https://docs.cloud.google.com/sdk/gcloud/reference/run/services/proxy) explains how Cloud Run authentication is attached to local requests.

## Finding your way around the app

- **Superusers** manage staff accounts and events. Open an event to manage it, or use **Create event** to make one.
- **Event managers** manage check-in, attendees, photographers, and processed photos for their events. **Marketing Consent** opens the gallery filters. Choose a channel before downloading individual photos or a ZIP, and choose blurred images or reviewed AI replacements.
- **Photographers** upload photos to assigned events and see their own original uploads.
- **Attendees** use an event check-in link and choose their permissions. Photo delivery and permission to use photos in marketing are separate choices.

For a test photographer with a fake email address, create an email/password account in **Firebase Authentication**, then use **Superuser → Accounts** to save its Photographer role and assign an event. Direct assignment does not send email. A Firestore profile alone is not a login account. The **Invite photographer** form sends email and needs a deliverable address permitted by the email provider.

Because Cloud Run is private, check-in and gallery links also require cloud access. A link containing `localhost` opens on the recipient's own computer, which must have the proxy running on that port.

## Project layout

Paths below are relative to this application folder.

| Location | What is there |
| --- | --- |
| [src/components/](./src/components/) | Superuser, manager, photographer, and attendee screens |
| [src/context/](./src/context/) | Authentication state |
| [src/services/](./src/services/) | Browser calls to Firebase and server endpoints |
| [src/lib/](./src/lib/) | Shared helpers, uploads, and marketing eligibility |
| [server.ts](./server.ts) | Express entry point; serves the UI and registers API routes |
| [server/](./server/) | Account management, uploads, invitations, galleries, image generation, and downloads |
| [jobs/](./jobs/) | Separate photo-processing and biometric-cleanup containers and deployment scripts |
| [tests/](./tests/) | Application tests; job-specific tests also live with the jobs |
| [scripts/](./scripts/) | Manual image-generation experiments |
| [Dockerfile](./Dockerfile) | Web container build |
| [firebase.json](./firebase.json) | Database selection and Firebase rules configuration |
| [firebase-applet-config.json](./firebase-applet-config.json) | Firebase browser configuration; still used by the app |

The repository's [research scripts](../src/scripts/) and [notebooks](../notebooks/) contain dataset exploration and face-pipeline benchmarks. They are separate from the deployed web app. Historical application files are kept in a local, ignored archive and are not included in deployments or future clones.

## Run the code locally — developers only

This runs a local web server rather than connecting to the deployed web server. It still uses the configured cloud database and bucket, so changes can affect shared event data.

Use Node.js 22.13 or newer. From the repository root:

```sh
cd "application files"
npm ci
cp .env.example .env.local
gcloud auth application-default login
```

Fill in [.env.local using the example](./.env.example). If using Application Default Credentials, remove the example `GOOGLE_APPLICATION_CREDENTIALS` placeholder from your local file. Set `APP_BASE_URL=http://localhost:3000` for testing on the same computer.

```sh
npm run dev
```

Open **[http://localhost:3000](http://localhost:3000)**. This is the development server; the Cloud Run proxy normally uses port **8080**. Application Default Credentials are for the local server's Google API calls and are separate from `gcloud auth login`.

Useful checks after changing code:

```sh
npm run lint
npm run test:accounts
npm run test:uploads
npm run test:marketing
npm run build
npm run test:production
```

Some checks use test doubles rather than live Firebase services. Also check sign-in, event access, an upload, and a processed-photo download against the intended environment.

## Deploy the web app — maintainers only

The existing deployment uses these resources:

| Resource | Value |
| --- | --- |
| Project | `mids-capstone-ajt` |
| Region | `us-east1` |
| Web service | `lumina-app` |
| Firestore database | `ai-studio-a1858ef2-f062-409f-aaff-1218861a9484` |
| Storage bucket | `mids-capstone-ajt.firebasestorage.app` |

The service and database names are historical resource identifiers. Renaming the application does not rename those resources.

From the **repository root**, run:

```sh
gcloud run deploy lumina-app --source "./application files" --project mids-capstone-ajt --region us-east1
```

If your terminal is already inside this application folder, use `--source .` instead. Selecting the repository root as the source can trigger Python buildpack detection instead of using the web app's Dockerfile.

This builds the web container in Cloud Build and deploys a new Cloud Run revision. Keep the existing private access policy. The deployer needs Cloud Build/Cloud Run deployment permissions and permission to use the service's runtime account; ordinary app users do not need these.

The web service's runtime account also needs access to its database and bucket, Firebase Authentication management permissions for account administration, and Secret Manager Secret Accessor on the secrets it uses. These permissions belong to the running service account, separately from human users' permissions.

### Email and image-generation configuration

Set ordinary environment variables and secret references on **Cloud Run → lumina-app → Edit & deploy new revision → Variables & Secrets**.

| Setting | Purpose |
| --- | --- |
| `GCP_PROJECT_ID`, `FIRESTORE_DATABASE_ID`, `STORAGE_BUCKET` | Select the existing cloud resources |
| `APP_BASE_URL` | Address used in invitation and gallery links |
| `EMAIL_FROM` | Email sender address |
| `RESEND_API_KEY` | Resend key, stored in Secret Manager |
| `GALLERY_TOKEN_SECRET` | Stable random secret of at least 32 characters, stored in Secret Manager |
| `GEMINI_API_KEY` | Image-generation key, stored in Secret Manager |
| `GEMINI_IMAGE_MODEL` | Optional model override; the code defaults to `gemini-2.5-flash-image` |

Creating a secret alone does not configure the app: reference it as an environment variable with the exact name above. Store raw secret values without surrounding quotes. Local environment files are not uploaded with the container.

For the proxy-based demo, `APP_BASE_URL=http://localhost:8080` creates links that open through a proxy on that computer. With Resend's `onboarding@resend.dev` test sender, recipients must use the email address associated with the Resend account. Sending to other recipients requires a verified sender domain. Production also requires the dedicated gallery-token secret; the local development fallback is not used there.

Gemini receives image crops for face replacement. The face-matching jobs run separately with their own model weights.

### Jobs, schedules, and rules

Deploying the web app does not update processing jobs, schedules, or Firebase rules.

- [Check-in embedder](./jobs/embed_checkin_photos/README.md): creates attendee embeddings. This checkout is missing its referenced Dockerfile; restore that before trying to rebuild it.
- [Photo matcher](./jobs/match_and_redact_photos/README.md): matches attendees, writes thumbnail focus metadata, and produces redacted images.
- [Biometric cleanup](./jobs/cleanup_biometrics/README.md): removes expired biometric fields while retaining registration data and photos. Its deployment script controls dry-run mode and the daily scheduler; `APPLY=true` enables scheduled deletion.

Review the current scripts before using them. The combined jobs deployment script deletes and recreates jobs, so it should not be used as a routine image refresh.

Firebase rules are deployed separately using [firebase.json](./firebase.json). Review and test them before publishing; the checked-in Storage rules restrict staff client access. Do not run a blanket Firebase deployment just to update the web UI.
