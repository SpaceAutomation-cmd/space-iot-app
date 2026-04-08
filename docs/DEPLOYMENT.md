# Production Deployment Guide

This guide covers deploying the SpaceIoT app to production using Railway (backend) and Vercel (frontend).

---

## Part 1: Backend Deployment (Railway)

### 1.1 Railway Setup

1. Go to [railway.app](https://railway.app) and sign in / create account
2. Create a new project → select "Deploy from GitHub"
3. Connect your GitHub account and select the `space-iot-app` repository
4. Railway will auto-detect the monorepo structure; configure to deploy the `backend` directory

### 1.2 Environment Variables (Railway)

In the Railway dashboard, go to **Variables** and set:

```
NODE_ENV=production
PORT=5000

# MongoDB (use your production MongoDB URI)
MONGODB_URI=mongodb+srv://<user>:<pass>@cluster.mongodb.net/spaceiot?retryWrites=true&w=majority

# JWT
JWT_SECRET=<generate-secure-random-string>

# MQTT Configuration (production)
MQTT_MODE=cloud
MQTT_BROKER_URL=api.spaceautotech.com
MQTT_PORT=8883
MQTT_USERNAME=<broker-username>
MQTT_PASSWORD=<broker-password>

# CORS & Frontend
FRONTEND_URL=https://iot.spaceautotech.com

# Google OAuth (from Google Cloud Console)
GOOGLE_CLIENT_ID=<your-google-client-id>
AUTH_GOOGLE_SECRET=<your-google-secret>

# Encryption (for WiFiConfig)
ENCRYPTION_KEY=<generate-32-character-hex-string>

# Backend Host for MQTT (used by ESP32 registration endpoint)
BACKEND_HOST=api.spaceautotech.com
```

**Generate secure secrets:**
```bash
# JWT_SECRET
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# ENCRYPTION_KEY
node -e "console.log(require('crypto').randomBytes(16).toString('hex'))"
```

### 1.3 Custom Domain (Railway)

1. In Railway project settings, go to **Networking**
2. Add custom domain: `api.spaceautotech.com`
3. Railway will provide DNS records (CNAME or A record)
4. Update DNS provider (wherever your domain is registered) with the provided records
5. Wait for DNS propagation (~5-15 minutes)

### 1.4 MongoDB Setup

If not already set up:

1. Go to [MongoDB Atlas](https://www.mongodb.com/cloud/atlas)
2. Create a cluster (free tier available)
3. Create a database user with strong password
4. Add Railway's IP to Network Access (or allow 0.0.0.0/0 for simplicity, then restrict later)
5. Copy the connection string and use it in `MONGODB_URI`

### 1.5 Verify Backend Deployment

```bash
# After Railway deployment completes
curl -X GET https://api.spaceautotech.com/health
# Should return 200 OK

# Check logs in Railway dashboard for any startup errors
```

---

## Part 2: Frontend Deployment (Vercel)

### 2.1 Vercel Setup

1. Go to [vercel.com](https://vercel.com) and sign in / create account
2. Click "Add New..." → "Project"
3. Import from Git → select `space-iot-app` repository
4. **Important:** Set **Root Directory** to `frontend`
5. Click "Deploy"

### 2.2 Environment Variables (Vercel)

In Vercel project settings, go to **Settings → Environment Variables** and set:

```
NEXT_PUBLIC_API_URL=https://api.spaceautotech.com
NEXT_PUBLIC_GOOGLE_CLIENT_ID=<same-as-backend>
NEXT_PUBLIC_SITE_URL=https://iot.spaceautotech.com
```

**Note:** These are `NEXT_PUBLIC_*` so they're embedded in the browser bundle. Never include secrets here.

### 2.3 Build & Deployment Settings (Vercel)

In Vercel project settings:

- **Framework Preset:** Next.js (auto-detected)
- **Build Command:** `npm run build`
- **Output Directory:** `.next`
- **Install Command:** `npm install`

These should be auto-detected. Verify they're correct before deploying.

### 2.4 API Rewrites (vercel.json)

The file `frontend/vercel.json` should already contain rewrites to proxy API calls.

### 2.5 Custom Domain (Vercel)

1. In Vercel project, go to **Settings → Domains**
2. Add domain: `iot.spaceautotech.com`
3. Vercel will provide DNS records
4. Update DNS provider with the CNAME record
5. Wait for DNS propagation (~5-15 minutes)
6. Verify domain is marked as "Valid Configuration"

### 2.6 Verify Frontend Deployment

```bash
# After Vercel deployment completes
curl -I https://iot.spaceautotech.com
# Should return 200 OK and HTML content

# Check Vercel logs for any build errors
```

---

## Part 3: Domain & DNS Configuration

### Domains to Configure

| Domain | Service | Type |
|--------|---------|------|
| `api.spaceautotech.com` | Railway (Backend) | CNAME or A record |
| `iot.spaceautotech.com` | Vercel (Frontend) | CNAME record |

---

## Part 4: Post-Deployment Checklist

### Backend (API)

- [ ] `curl https://api.spaceautotech.com/health` returns 200
- [ ] MongoDB connection logs show "Connected to MongoDB"
- [ ] MQTT client logs show "MQTT broker connected"
- [ ] Check Railway logs for any errors

### Frontend

- [ ] `https://iot.spaceautotech.com` loads without CORS errors
- [ ] Check browser console for any API call errors
- [ ] Test login flow: navigate to `/login`
- [ ] Test protected routes: after login, navigate to `/dashboard`

### ESP32 Devices

After both services are live:

1. Update ESP32 firmware to use production endpoint:
   - In the captive portal, go to **⚙ Advanced Settings**
   - Set Backend URL to: `https://api.spaceautotech.com`
   - Set MQTT Broker Host to: `api.spaceautotech.com`
   - Save and device will re-register with production backend

2. Verify device data flow:
   - Device should appear in `/devices` list
   - Open `/devices/{id}` to see live pressure graph and relay control
   - Toggle a relay → physical relay should change

---

## Troubleshooting

### Backend won't start
- Check Railway logs: MONGODB_URI may be incorrect
- Verify JWT_SECRET and ENCRYPTION_KEY are set
- Check NODE_ENV=production

### Frontend build fails
- Check Vercel logs for TypeScript errors
- Run `npm run build` locally to debug
- Verify NEXT_PUBLIC_API_URL is set correctly

### API calls return CORS errors
- Verify FRONTEND_URL in backend .env = https://iot.spaceautotech.com
- Check vercel.json rewrites are correct

### DNS not resolving
```bash
nslookup api.spaceautotech.com
nslookup iot.spaceautotech.com
# Should show Railway/Vercel IPs
```

