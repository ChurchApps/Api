import { localDirectory } from "../infrastructure/localSQLite.js";
import { readFileSync } from "node:fs";
import { demoDirectorySqliteEnabled } from "../infrastructure/demo/ChurchStore.js";
import { productionDirectorySqliteEnabled } from "../infrastructure/demo/productionChurchStorage.js";
import { EnvironmentBase } from "@churchapps/apihelper";
import { readSsmParameters } from "./SsmParameters.js";
import { DatabaseUrlParser, DatabaseConfig } from "./DatabaseUrlParser.js";

// Settings read from the per-environment config file (config/<env>.json) that initBase loads.
interface EnvironmentConfigFile {
  aiProvider?: string;
  apiUrl?: string;
  attendanceApi?: string;
  b1AdminRoot?: string;
  b1AppRoot?: string;
  caddyHost?: string;
  caddyPort?: string;
  commonsLicenseGrants?: string;
  commonsMusicEditors?: string;
  commonsSongLimits?: string;
  contentApi?: string;
  contentRoot?: string;
  deliveryProvider?: string;
  doingApi?: string;
  fileStore?: string;
  givingApi?: string;
  lessonsApi?: string;
  mailSystem?: string;
  membershipApi?: string;
  messagingApi?: string;
  ministryStuffApi?: string;
  ministryStuffContentRoot?: string;
  s3Bucket?: string;
  storeApi?: string;
  supportEmail?: string;
  webPushPublicKey?: string;
  webPushSubject?: string;
  worshipCommonsRoot?: string;
  emailOnRegistration?: boolean;
}

const DOCKER_DEFAULT_JWT = "please-change-this-jwt-secret";
const DOCKER_DEFAULT_ENCRYPTION = "PleaseChangeThisDockerDefaultKey";

export class Environment extends EnvironmentBase {
  // Current environment and server configuration
  static currentEnvironment: string;
  static port: number;
  static socketUrl: string;

  // API URLs for modules
  static membershipApi: string;
  static attendanceApi: string;
  static contentApi: string;
  static givingApi: string;
  static messagingApi: string;
  static doingApi: string;
  static storeApi: string;
  static lessonsApi: string;
  static ministryStuffApi: string;
  static ministryStuffServiceKey: string;
  static ministryStuffContentRoot: string;

  // Database connections per module
  static dbConnections: Map<string, DatabaseConfig> = new Map();

  // Membership API specific
  static jwtExpiration: string;
  static oauthAccessTokenSeconds: number;
  static emailOnRegistration: boolean;
  static supportEmail: string;
  static b1AdminRoot: string;
  static b1AppRoot: string;
  static worshipCommonsRoot: string;
  /** comma-separated user ids or emails allowed to review WorshipCommons submissions without Server/Admin */
  static commonsMusicEditors: string;
  /** comma-separated userId:limit overrides of the default 20-song lifetime cap (0 = banned) */
  static commonsSongLimits: string;
  static commonsLicenseGrants: string;
  static hubspotKey: string;
  static mauticUrl: string;
  static mauticUser: string;
  static mauticPassword: string;
  static caddyHost: string;
  static caddyPort: string;
  static mailSystem: string;
  static appName: string;
  static appEnv: string;

  // Content API specific
  static youTubeApiKey: string;
  static pexelsKey: string;
  static vimeoToken: string;
  static apiBibleKey: string;
  static youVersionApiKey: string;
  static praiseChartsConsumerKey: string;
  static praiseChartsConsumerSecret: string;

  // Giving API specific
  static googleRecaptchaSecretKey: string;
  static captchaEnforce: boolean = process.env.CAPTCHA_ENFORCE === "true";

  // AI provider configuration (shared across multiple modules)
  static aiProvider: string;
  static openRouterApiKey: string;
  static openAiApiKey: string;

  // WebSocket configuration
  static websocketUrl: string;
  static websocketPort: number;

  // File storage configuration
  static fileStore: string;
  static s3Bucket: string;
  static contentRoot: string;

  // Delivery provider
  static deliveryProvider: string;

  // Web Push (VAPID) configuration
  static webPushPublicKey: string;
  static webPushPrivateKey: string;
  static webPushSubject: string;
  static webPushPublicKeySource: string;
  static webPushPrivateKeySource: string;

  // CORS configuration
  static corsOrigin: string;

  // SSO (Google / Microsoft social login) configuration
  static googleSsoClientId: string;
  static googleSsoClientSecret: string;
  static microsoftSsoClientId: string;
  static microsoftSsoClientSecret: string;
  static ssoAllowedOrigins: string;

  // Legacy support for old API environment variables
  static encryptionKey: string;
  static serverPort: number;
  static socketPort: number;
  static apiEnv: string;
  static jwtSecret: string;

  static async init(environment: string) {
    const productionDirectory = productionDirectorySqliteEnabled();
    environment = environment.toLowerCase();
    const demoDirectory = demoDirectorySqliteEnabled();
    // The generic base initializer reads a legacy MySQL URL from SSM, even
    // when the API has no MySQL configuration. Hosted functions use the
    // stage config and their injected secrets exclusively.
    const local = !!localDirectory();
    const sqlite = productionDirectory || demoDirectory || local;
    const data = sqlite
      ? JSON.parse(readFileSync(local ? "config/selfhost.json" : productionDirectory ? "config/prod.json" : "config/demo.json", "utf8"))
      : await this.initBase(environment, { appName: "API", fileMap: { railway: "railway.json", docker: "docker.json" } });

    this.port = process.env.PORT ? parseInt(process.env.PORT) : (process.env.SERVER_PORT ? parseInt(process.env.SERVER_PORT) : 8084);
    this.socketUrl = process.env.SOCKET_URL;

    // Legacy environment variable support
    this.appEnv = environment;
    this.apiEnv = this.appEnv;
    this.serverPort = this.port;
    this.socketPort = process.env.SOCKET_PORT ? parseInt(process.env.SOCKET_PORT) : 8087;
    this.encryptionKey = process.env.ENCRYPTION_KEY || "";
    this.appName = data.appName || "API";
    this.corsOrigin = process.env.CORS_ORIGIN || "*";
    this.jwtSecret = process.env.JWT_SECRET || "";
    this.assertRuntimeSecrets(environment);
    this.currentEnvironment = environment;

    // Integration secrets: env var first (parity with other integration secrets), else the SSM params
    // the deploy created, read in one batched call so a burst of cold starts is not throttled.
    // GOCURRICULUM_CLIENT_SECRET is consumed by setProviderSecret in ProviderProxyController, whose
    // controller module is imported after this runs.
    const ssmSecrets: Record<string, string> = {
      GOCURRICULUM_CLIENT_SECRET: `/${environment}/gocurriculumClientSecret`,
      GOCURRICULUM_FEEDS: `/${environment}/gocurriculumFeeds`,
      GOOGLE_DRIVE_CLIENT_SECRET: `/${environment}/googleDriveClientSecret`,
      ONEDRIVE_CLIENT_SECRET: `/${environment}/onedriveClientSecret`
    };
    const missing = Object.keys(ssmSecrets).filter((key) => !process.env[key]);
    if (!local && missing.length > 0) {
      const values = await readSsmParameters(missing.map((key) => ssmSecrets[key]));
      missing.forEach((key) => { process.env[key] = values[ssmSecrets[key]]; });
    }

    this.initializeModuleConfigs(data);
    if (demoDirectory && Object.keys(process.env).some(key => key.endsWith("_CONNECTION_STRING") && process.env[key])) {
      throw new Error("SQLite demo must not have database credentials");
    }
    if (sqlite) {
      Object.assign(EnvironmentBase, {
        appName: data.appName,
        appEnv: environment,
        connectionString: "",
        encryptionKey: this.encryptionKey,
        jwtSecret: this.jwtSecret,
        smtpHost: process.env.SMTP_HOST ?? "",
        smtpPass: process.env.SMTP_PASS ?? "",
        smtpSecure: process.env.SMTP_SECURE === "true",
        smtpUser: process.env.SMTP_USER ?? ""
      });
      this.dbConnections.clear();
    } else await this.initializeDatabaseConnections(data);
    await this.initializeAppConfigs(data);
  }

  static isDevLikeEnvironment() {
    return this.currentEnvironment === "dev" || this.currentEnvironment === "docker" || this.currentEnvironment === "local";
  }

  private static assertRuntimeSecrets(environment: string) {
    const jwt = this.jwtSecret || "";
    const enc = this.encryptionKey || "";
    // Refusing to boot would break self-hosters who upgrade in place, so docker only warns.
    if (environment === "docker") {
      if (!jwt || jwt === DOCKER_DEFAULT_JWT) console.warn("SECURITY WARNING: JWT_SECRET is unset or the public docker-compose default. Anyone can forge admin logins on this server. Set JWT_SECRET in .env to a long random value and restart.");
      if (!enc || enc === DOCKER_DEFAULT_ENCRYPTION) console.warn("SECURITY WARNING: ENCRYPTION_KEY is unset or the public docker-compose default, so stored payment/storage credentials are readable by anyone with the database. Set ENCRYPTION_KEY in .env (32 characters) before storing credentials; changing it later makes existing encrypted values unreadable.");
      else if (enc.length !== 32) throw new Error(`ENCRYPTION_KEY must be exactly 32 characters (got ${enc.length}); aes-256-ctr cannot use it`);
      return;
    }
    if (environment === "dev" || environment === "local") return;
    if (jwt === DOCKER_DEFAULT_JWT) throw new Error("JWT_SECRET is set to the public docker-compose default");
    if (enc === DOCKER_DEFAULT_ENCRYPTION) throw new Error("ENCRYPTION_KEY is set to the public docker-compose default");
    if (!jwt || jwt.length < 32 || jwt === "jwt-secret-dev") throw new Error("JWT_SECRET is empty, shorter than 32 characters, or set to the development sample");
    if (!enc) throw new Error("ENCRYPTION_KEY is empty");
    // staging still has the committed sample; refusing it leaves the Lambda half-booted
    if (environment === "prod" && enc === "aSecretKeyOfExactly192BitsLength") throw new Error("ENCRYPTION_KEY is set to the development sample");
  }

  private static initializeModuleConfigs(config: EnvironmentConfigFile) {
    // These can be overridden in monolith for internal calls
    this.membershipApi = config.membershipApi || config.apiUrl + "/membership";
    this.attendanceApi = config.attendanceApi || config.apiUrl + "/attendance";
    this.contentApi = config.contentApi || config.apiUrl + "/content";
    this.givingApi = config.givingApi || config.apiUrl + "/giving";
    this.messagingApi = config.messagingApi || config.apiUrl + "/messaging";
    this.doingApi = config.doingApi || config.apiUrl + "/doing";
    this.storeApi = process.env.STORE_API_URL || config.storeApi || "";
    this.lessonsApi = process.env.LESSONS_API_URL || config.lessonsApi || "";
    this.ministryStuffApi = process.env.MINISTRYSTUFF_API_URL || config.ministryStuffApi || "";
    this.ministryStuffServiceKey = process.env.MINISTRYSTUFF_SERVICE_KEY || "";
    this.ministryStuffContentRoot = process.env.MINISTRYSTUFF_CONTENT_ROOT || config.ministryStuffContentRoot || "";
  }

  static async initializeDatabaseConnections(_config: EnvironmentConfigFile) {
    const modules = [
      "membership", "attendance", "content", "giving", "messaging", "doing", "reporting", "commons"
    ];

    // Special case: DoingApi needs access to membership database
    if (process.env.DOING_MEMBERSHIP_CONNECTION_STRING) {
      try {
        const dbConfig = DatabaseUrlParser.parseConnectionString(process.env.DOING_MEMBERSHIP_CONNECTION_STRING);
        this.dbConnections.set("membership-doing", dbConfig);
        console.debug("✅ Loaded membership database config for doing module from DOING_MEMBERSHIP_CONNECTION_STRING");
      } catch (error) {
        console.error(`❌ Failed to parse DOING_MEMBERSHIP_CONNECTION_STRING: ${error}`);
      }
    }

    // Load database connections from a single, canonical env var per module: <MODULE>_CONNECTION_STRING
    const successfulConnections: string[] = [];
    const failedConnections: string[] = [];

    for (const moduleName of modules) {
      const envVar = `${moduleName.toUpperCase()}_CONNECTION_STRING`;
      const connString = process.env[envVar];

      if (connString) {
        try {
          const dbConfig = DatabaseUrlParser.parseConnectionString(connString);
          this.dbConnections.set(moduleName, dbConfig);
          console.debug(`✅ Loaded ${moduleName} database config from ${envVar}`);
          successfulConnections.push(moduleName);
        } catch (error) {
          console.error(`❌ Failed to parse ${moduleName} connection string from ${envVar}: ${error}`);
          failedConnections.push(moduleName);
        }
      } else {
        console.log(`⚠️ Missing required env var for ${moduleName} connection string: ${envVar}`);
        failedConnections.push(moduleName);
      }
    }

    // Only throw if critical modules failed (membership is always critical)
    if (failedConnections.includes("membership")) {
      throw new Error("Critical database module 'membership' failed to load from environment variables");
    }
  }

  static async initializeAppConfigs(config: EnvironmentConfigFile) {
    // WebSocket configuration
    this.websocketUrl = process.env.SOCKET_URL || "";
    this.websocketPort = process.env.SOCKET_PORT ? parseInt(process.env.SOCKET_PORT) : 8087;

    // File storage configuration
    this.fileStore = process.env.FILE_STORE || config.fileStore;
    this.s3Bucket = process.env.AWS_S3_BUCKET || config.s3Bucket || "";
    this.contentRoot = process.env.CONTENT_ROOT || config.contentRoot;
    this.deliveryProvider = process.env.DELIVERY_PROVIDER || config.deliveryProvider;

    // Sync overrides to EnvironmentBase fields that apihelper reads directly
    EnvironmentBase.fileStore = this.fileStore;
    EnvironmentBase.s3Bucket = this.s3Bucket;
    EnvironmentBase.contentRoot = this.contentRoot;

    // Membership API specific
    this.jwtExpiration = "2 days";
    const oauthTtl = parseInt(process.env.OAUTH_ACCESS_TOKEN_SECONDS || "", 10);
    this.oauthAccessTokenSeconds = Number.isFinite(oauthTtl) && oauthTtl > 0 ? oauthTtl : 7 * 24 * 3600;
    this.emailOnRegistration = process.env.EMAIL_ON_REGISTRATION === "true" || config.emailOnRegistration === true;
    this.supportEmail = process.env.SUPPORT_EMAIL || config.supportEmail || "support@churchapps.org";
    this.b1AdminRoot = process.env.B1ADMIN_ROOT || config.b1AdminRoot || "https://admin.staging.b1.church";
    this.b1AppRoot = process.env.B1APP_ROOT || config.b1AppRoot || "https://{subdomain}.b1.church";
    this.worshipCommonsRoot = process.env.WORSHIPCOMMONS_ROOT || config.worshipCommonsRoot || "";
    this.commonsMusicEditors = process.env.COMMONS_MUSIC_EDITORS || config.commonsMusicEditors || "";
    this.commonsSongLimits = process.env.COMMONS_SONG_LIMITS || config.commonsSongLimits || "";
    this.commonsLicenseGrants = process.env.COMMONS_LICENSE_GRANTS || config.commonsLicenseGrants || "";
    this.mailSystem = process.env.MAIL_SYSTEM ?? config.mailSystem ?? "";
    EnvironmentBase.mailSystem = this.mailSystem;

    // AI provider configuration (shared)
    this.aiProvider = process.env.AI_PROVIDER || config.aiProvider || "openrouter";

    // Config strictly from environment variables (with config file fallback for non-secrets)
    this.hubspotKey = process.env.HUBSPOT_KEY || "";
    this.mauticUrl = process.env.MAUTIC_URL || "";
    this.mauticUser = process.env.MAUTIC_USER || "";
    this.mauticPassword = process.env.MAUTIC_PASSWORD || "";
    this.caddyHost = process.env.CADDY_HOST || config.caddyHost || "";
    this.caddyPort = process.env.CADDY_PORT || config.caddyPort || "";
    this.youTubeApiKey = process.env.YOUTUBE_API_KEY || "";
    this.pexelsKey = process.env.PEXELS_KEY || "";
    this.vimeoToken = process.env.VIMEO_TOKEN || "";
    this.apiBibleKey = process.env.API_BIBLE_KEY || "";
    this.youVersionApiKey = process.env.YOUVERSION_API_KEY || "";
    this.praiseChartsConsumerKey = process.env.PRAISECHARTS_CONSUMER_KEY || "";
    this.praiseChartsConsumerSecret = process.env.PRAISECHARTS_CONSUMER_SECRET || "";
    this.googleRecaptchaSecretKey = process.env.GOOGLE_RECAPTCHA_SECRET_KEY || "";
    this.captchaEnforce = process.env.CAPTCHA_ENFORCE === "true";
    this.openRouterApiKey = process.env.OPENROUTER_API_KEY || "";
    this.openAiApiKey = process.env.OPENAI_API_KEY || "";
    this.webPushPublicKey = process.env.WEB_PUSH_PUBLIC_KEY || config.webPushPublicKey || "";
    this.webPushPrivateKey = process.env.WEB_PUSH_PRIVATE_KEY || "";
    this.webPushSubject = process.env.WEB_PUSH_SUBJECT || config.webPushSubject || "mailto:support@churchapps.org";
    this.webPushPublicKeySource = process.env.WEB_PUSH_PUBLIC_KEY ? "env" : (config.webPushPublicKey ? `config:${this.currentEnvironment}` : "missing");
    this.webPushPrivateKeySource = process.env.WEB_PUSH_PRIVATE_KEY ? "env" : "missing";

    // SSO secrets are environment-only (never committed to config files)
    this.googleSsoClientId = process.env.GOOGLE_SSO_CLIENT_ID || "";
    this.googleSsoClientSecret = process.env.GOOGLE_SSO_CLIENT_SECRET || "";
    this.microsoftSsoClientId = process.env.MICROSOFT_SSO_CLIENT_ID || "";
    this.microsoftSsoClientSecret = process.env.MICROSOFT_SSO_CLIENT_SECRET || "";
    this.ssoAllowedOrigins = process.env.SSO_ALLOWED_ORIGINS || "";

    console.debug("✅ Configuration parameters loaded from environment variables");
  }

  static get isMailConfigured(): boolean {
    return !!Environment.mailSystem && Environment.mailSystem !== "";
  }

  static getDatabaseConfig(moduleName: string): DatabaseConfig | undefined {
    const config = this.dbConnections.get(moduleName);
    if (!config) {
      console.warn(`⚠️ Database config for ${moduleName} not available`);
    }
    return config;
  }

  static getConnectionStatus(): { loaded: string[]; missing: string[]; total: number } {
    const expectedModules = [
      "membership", "attendance", "content", "giving", "messaging", "doing", "reporting", "commons"
    ];
    const loadedModules = localDirectory() || productionDirectorySqliteEnabled() || demoDirectorySqliteEnabled()
      ? expectedModules : Array.from(this.dbConnections.keys()).filter((key) => !key.includes("-"));
    const missing = expectedModules.filter((m) => !loadedModules.includes(m));

    return {
      loaded: loadedModules,
      missing,
      total: expectedModules.length
    };
  }

  static getAllDatabaseConfigs(): Map<string, DatabaseConfig> {
    return this.dbConnections;
  }
}
