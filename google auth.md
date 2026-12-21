# Google Auth

This document records the current Google OAuth and cookie-auth setup found in the repository. No secrets or credential values are included.

## Backend callback route

The route is registered in [`server/src/routes/auth.routes.ts`](./server/src/routes/auth.routes.ts):

```ts
authRouter.get("/google", asyncHandler(loginWithGoogle));
authRouter.get("/google/callback", asyncHandler(googleCallback));
```

The callback handler is in [`server/src/controllers/auth.controller.ts`](./server/src/controllers/auth.controller.ts). The redirect URI is built from the incoming request:

```ts
function getGoogleRedirectUri(req: Request) {
  return `${req.protocol}://${req.get("host")}/api/auth/google/callback`;
}
```

The callback reads and clears the temporary OAuth state and verifier cookies, exchanges Google's authorization code, validates the returned ID token, creates or updates the user, sets the auth cookie, and redirects to the frontend. The callback implementation currently follows this flow:

```ts
export async function googleCallback(req: Request, res: Response) {
  const code = typeof req.query.code === "string" ? req.query.code.trim() : "";
  const state = typeof req.query.state === "string" ? req.query.state.trim() : "";
  const storedState =
    typeof req.cookies?.[GOOGLE_STATE_COOKIE] === "string"
      ? req.cookies[GOOGLE_STATE_COOKIE]
      : "";
  const codeVerifier =
    typeof req.cookies?.[GOOGLE_VERIFIER_COOKIE] === "string"
      ? req.cookies[GOOGLE_VERIFIER_COOKIE]
      : "";

  clearTempOAuthCookie(res, GOOGLE_STATE_COOKIE);
  clearTempOAuthCookie(res, GOOGLE_VERIFIER_COOKIE);

  if (!env.GOOGLE_CLIENT_ID) {
    return res.redirect(`${getFrontendOrigin()}/auth?google=missing-client-id`);
  }

  if (!code || !state || !storedState || state !== storedState || !codeVerifier) {
    return res.redirect(`${getFrontendOrigin()}/auth?google=invalid-state`);
  }

  try {
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        ...(env.GOOGLE_CLIENT_SECRET
          ? { client_secret: env.GOOGLE_CLIENT_SECRET }
          : {}),
        code,
        code_verifier: codeVerifier,
        grant_type: "authorization_code",
        redirect_uri: getGoogleRedirectUri(req),
      }),
    });

    const tokenPayload = (await tokenResponse.json()) as GoogleTokenResponse;

    if (!tokenResponse.ok || !tokenPayload.id_token) {
      return res.redirect(`${getFrontendOrigin()}/auth?google=token-exchange-failed`);
    }

    const tokenInfoResponse = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(tokenPayload.id_token)}`
    );
    const tokenInfo = (await tokenInfoResponse.json()) as GoogleTokenInfoResponse;

    if (
      !tokenInfoResponse.ok ||
      tokenInfo.aud !== env.GOOGLE_CLIENT_ID ||
      tokenInfo.email_verified !== "true" ||
      !tokenInfo.email ||
      !tokenInfo.sub
    ) {
      return res.redirect(`${getFrontendOrigin()}/auth?google=token-invalid`);
    }

    const email = tokenInfo.email.toLowerCase();
    const googleId = tokenInfo.sub;
    const fullName = tokenInfo.name?.trim() || email.split("@")[0] || "Google User";

    const existingByGoogleId = await prisma.user.findUnique({ where: { googleId } });
    const existingByEmail = existingByGoogleId
      ? null
      : await prisma.user.findUnique({ where: { email } });

    const user = existingByGoogleId
      ? await prisma.user.update({
          where: { id: existingByGoogleId.id },
          data: {
            fullName: existingByGoogleId.fullName ?? fullName,
            email,
            googleId,
            authProvider: "GOOGLE",
          },
        })
      : existingByEmail
        ? await prisma.user.update({
            where: { id: existingByEmail.id },
            data: {
              fullName: existingByEmail.fullName ?? fullName,
              googleId,
              authProvider: "GOOGLE",
            },
          })
        : await prisma.user.create({
            data: {
              fullName,
              email,
              googleId,
              authProvider: "GOOGLE",
            },
          });

    const token = signAccessToken({
      sub: user.id,
      email: user.email,
      role: user.role,
    });
    setAuthCookie(res, token);

    return res.redirect(
      `${getFrontendOrigin()}${user.role === "ADMIN" ? "/admin" : "/"}`
    );
  } catch (_error) {
    return res.redirect(`${getFrontendOrigin()}/auth?google=failed`);
  }
}
```

## Cookies

The cookie helpers are in `server/src/controllers/auth.controller.ts`. The auth cookie uses `sameSite: "lax"` and is HTTP-only. In production it also uses `secure: true` and `domain: ".justkidin.store"`; in development it uses `secure: false` and has no explicit domain. The auth cookie lasts seven days. Temporary OAuth cookies are separate: they expire after ten minutes, use `path: "/"`, and their settings are unchanged by this auth-cookie configuration.

```ts
function setTempOAuthCookie(res: Response, name: string, value: string) {
  res.cookie(name, value, {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: env.NODE_ENV === "production" ? "none" : "lax",
    maxAge: 1000 * 60 * 10,
    path: "/",
  });
}

function clearTempOAuthCookie(res: Response, name: string) {
  res.clearCookie(name, {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: env.NODE_ENV === "production" ? "none" : "lax",
    path: "/",
  });
}

const authCookieOptions = {
  httpOnly: true,
  secure: env.NODE_ENV === "production",
  sameSite: "lax" as const,
  ...(env.NODE_ENV === "production" ? { domain: ".justkidin.store" } : {}),
};

function setAuthCookie(res: Response, token: string) {
  res.cookie("jk_access_token", token, {
    ...authCookieOptions,
    maxAge: 1000 * 60 * 60 * 24 * 7,
  });
}

function clearAuthCookie(res: Response) {
  res.clearCookie("jk_access_token", authCookieOptions);
}
```

## CORS and proxy

In [`server/src/app.ts`](./server/src/app.ts), Express trusts one proxy hop. CORS origins come from `CORS_ORIGIN`, and credentials are enabled:

```ts
app.set("trust proxy", 1);

const allowedOrigins = env.CORS_ORIGIN
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }

      callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
  })
);
```

## Frontend auth requests

The frontend calls `/api/auth/me` with cookies included and does not send an `Authorization` header:

```ts
const response = await fetch(`${API_BASE_URL}/api/auth/me`, {
  method: "GET",
  credentials: "include",
});
```

This GET pattern is used in:

- `client/my-app/app/components/header/page.tsx`
- `client/my-app/app/checkout/page.tsx`
- `client/my-app/app/admin/page.tsx`
- `client/my-app/app/admin/queries/page.tsx`
- `client/my-app/app/profile/page.tsx`

The Google sign-in button navigates the browser directly to the backend:

```ts
window.location.href = `${API_BASE_URL}/api/auth/google`;
```

## Backend URL environment variable

Frontend code reads `NEXT_PUBLIC_API_BASE_URL`, falling back to `http://localhost:5000`. It does not read `NEXT_PUBLIC_API_URL`.

The actual value configured in Vercel is not available from the repository. Check **Vercel → Project → Settings → Environment Variables** for `NEXT_PUBLIC_API_BASE_URL`. Do not put credentials or tokens in this public frontend variable.

## Security reminder

The auth controller contains a hardcoded admin login credential. Its value is intentionally omitted from this document. Move it to protected environment configuration and rotate it.
