import { createServer } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { once } from "node:events";

const nonce = () => randomBytes(32).toString("base64url");

// Use a fresh loopback listener and PKCE. No token is written to disk.
async function authorize(origin) {
  const verifier = nonce();
  const state = nonce();
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client_id = `http://127.0.0.1:${server.address().port}/`;
  const redirect_uri = client_id + "callback";
  const query = new URLSearchParams({
    client_id,
    redirect_uri,
    state,
    response_type: "code",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  let timer;
  try {
    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error("Sign-in timed out")), 180000);
      server.on("request", (req, res) => {
        const url = new URL(req.url, client_id);
        if (
          req.method !== "GET" ||
          req.headers.host !== new URL(client_id).host ||
          url.pathname !== "/callback" ||
          url.searchParams.get("state") !== state
        ) {
          res.writeHead(400).end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/plain",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        });
        const value = url.searchParams.get("code");
        if (!value) {
          res.end("Sign-in cancelled.");
          reject(Error("Sign-in cancelled"));
          return;
        }
        res.end("Return to your App Host terminal. You can close this tab.");
        resolve(value);
      });
      console.log(
        `Sign in with a Home Assistant admin account on this computer:\n${origin}/auth/authorize?${query}`,
      );
    });
    return {
      client_id,
      code,
      code_verifier: verifier,
      redirect_uri,
      grant_type: "authorization_code",
    };
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

export async function connect(address) {
  if (!address) throw Error("Set HA_URL or appHost.url in package.json");
  const url = new URL(address);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      ))
  ) {
    throw Error("Use an HTTPS Home Assistant origin or loopback HTTP");
  }
  const { origin } = url;
  const postToken = async (fields) =>
    fetch(`${origin}/auth/token`, {
      method: "POST",
      body: new URLSearchParams(fields),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  let token = process.env.HA_TOKEN,
    refresh,
    client,
    expiry = Infinity;
  async function exchange(fields) {
    const response = await postToken(fields);
    if (!response.ok)
      throw Error(`Home Assistant sign-in failed (${response.status})`);
    const data = await response.json();
    token = data.access_token;
    refresh = data.refresh_token ?? refresh;
    client = fields.client_id;
    expiry = Date.now() + (data.expires_in - 60) * 1000;
  }
  if (!token) await exchange(await authorize(origin));
  return {
    async request(path, body) {
      if (Date.now() >= expiry) {
        await exchange({
          client_id: client,
          refresh_token: refresh,
          grant_type: "refresh_token",
        });
      }
      const response = await fetch(`${origin}/api/app_host/${path}`, {
        method: body ? "POST" : "GET",
        redirect: "error",
        signal: AbortSignal.timeout(30000),
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: body && JSON.stringify(body),
      });
      if (!response.ok) {
        const reason =
          response.status === 409
            ? (await response.text()).slice(0, 300)
            : response.status === 403
              ? "Administrator access required"
              : response.status === 401
                ? "Check your Home Assistant credentials"
                : response.statusText;
        throw Error(`${path}: HTTP ${response.status} ${reason}`);
      }
      return response.json();
    },
    async close() {
      if (refresh) await postToken({ action: "revoke", token: refresh });
    },
  };
}
