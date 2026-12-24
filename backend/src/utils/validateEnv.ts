/**
 * Environment Variable Validation Module
 * Validates all required environment variables at startup
 * Exits with clear error messages if any are missing or invalid
 */

interface EnvConfig {
  required: boolean;
  minLength?: number;
  pattern?: RegExp;
  description: string;
  /** Invalid values only log a warning (the feature stays off) instead of aborting startup. */
  warnOnly?: boolean;
}

const envSchema: Record<string, EnvConfig> = {
  NODE_ENV: {
    required: false,
    description: 'Environment mode (development/production)'
  },
  PORT: {
    required: false,
    description: 'Server port'
  },
  MONGODB_URI: {
    required: true,
    description: 'MongoDB connection string'
  },
  JWT_SECRET: {
    required: true,
    minLength: 64,
    description: 'JWT signing secret (minimum 64 characters)'
  },
  JWT_REFRESH_SECRET: {
    required: false,
    minLength: 64,
    description: 'Optional separate refresh-token signing secret (minimum 64 characters, must differ from JWT_SECRET). If unset, a key derived from JWT_SECRET is used.'
  },
  WIFI_ENCRYPTION_KEY: {
    required: true,
    minLength: 64,
    pattern: /^[0-9a-fA-F]{64}$/,
    description: 'WiFi encryption key (exactly 64 hex characters for AES-256)'
  },
  TOTP_ENCRYPTION_KEY: {
    required: false,
    pattern: /^[0-9a-fA-F]{64}$/,
    description: 'Optional key for 2FA secrets at rest (exactly 64 hex characters). If unset, a key derived from WIFI_ENCRYPTION_KEY is used.'
  },
  GOOGLE_CLIENT_ID: {
    required: true,
    description: 'Google OAuth Client ID'
  },
  FRONTEND_URL: {
    required: true,
    description: 'Frontend URL for CORS'
  },
  MQTT_MODE: {
    required: false,
    description: 'MQTT mode: local (default), aws, or cloud'
  },
  CONTROLLER_COMMANDS_ENABLED: {
    required: false,
    pattern: /^(true|false)$/,
    description: '4G controller physical commands: "true" to enable; anything unset/other keeps them DISABLED'
  },
  CONTROLLER_MQTT_SUBSCRIBE: {
    required: false,
    pattern: /^(true|false)$/,
    warnOnly: true,
    description: '4G controller state subscription on external brokers (cloud/aws): exactly "true" to enable; any other value keeps it DISABLED'
  },
  CONTROLLER_MQTT_PUBLIC_HOST: {
    required: false,
    pattern: /^[A-Za-z0-9.-]{1,253}$/,
    description: 'Broker hostname shown to users when provisioning 4G controllers (hint only)'
  },
  CONTROLLER_MQTT_PUBLIC_PORT: {
    required: false,
    pattern: /^\d{1,5}$/,
    description: 'Broker port shown to users when provisioning 4G controllers (hint only)'
  }
};

// AWS IoT Core variables - required only when MQTT_MODE=aws
const awsEnvSchema: Record<string, EnvConfig> = {
  AWS_REGION: {
    required: true,
    description: 'AWS region for IoT Core'
  },
  AWS_IOT_ENDPOINT: {
    required: true,
    pattern: /^[a-z0-9-]+\.iot\.[a-z0-9-]+\.amazonaws\.com$/,
    description: 'AWS IoT Core endpoint'
  },
  AWS_IOT_CERT_PATH: {
    required: true,
    description: 'Path to AWS IoT certificate file'
  },
  AWS_IOT_KEY_PATH: {
    required: true,
    description: 'Path to AWS IoT private key file'
  },
  AWS_IOT_CA_PATH: {
    required: true,
    description: 'Path to AWS IoT CA certificate file'
  }
};

// Cloud MQTT variables - required only when MQTT_MODE=cloud
const cloudMqttEnvSchema: Record<string, EnvConfig> = {
  MQTT_BROKER_URL: {
    required: true,
    description: 'Cloud MQTT broker URL (e.g., mqtts://broker.hivemq.com:8883)'
  },
  MQTT_USERNAME: {
    required: false,
    description: 'Cloud MQTT broker username'
  },
  MQTT_PASSWORD: {
    required: false,
    description: 'Cloud MQTT broker password'
  }
};

interface ValidationError {
  variable: string;
  message: string;
}

export function validateEnv(): void {
  const errors: ValidationError[] = [];
  const mqttMode = process.env.MQTT_MODE || 'local';

  // Build schema based on MQTT_MODE
  let schema = { ...envSchema };
  if (mqttMode === 'aws') {
    schema = { ...schema, ...awsEnvSchema };
  } else if (mqttMode === 'cloud') {
    schema = { ...schema, ...cloudMqttEnvSchema };
  }

  for (const [name, config] of Object.entries(schema)) {
    const value = process.env[name];

    // Check required
    if (config.required && !value) {
      errors.push({
        variable: name,
        message: `Missing required environment variable: ${name} - ${config.description}`
      });
      continue;
    }

    // Skip optional vars that aren't set
    if (!value) continue;

    // Check minimum length
    if (config.minLength && value.length < config.minLength) {
      errors.push({
        variable: name,
        message: `${name} must be at least ${config.minLength} characters (got ${value.length}) - ${config.description}`
      });
    }

    // Check pattern
    if (config.pattern && !config.pattern.test(value)) {
      if (config.warnOnly) {
        console.warn(`  [WARN] ${name} has an unrecognised value; treating it as disabled - ${config.description}`);
        continue;
      }
      errors.push({
        variable: name,
        message: `${name} has invalid format - ${config.description}`
      });
    }
  }

  if (process.env.JWT_REFRESH_SECRET && process.env.JWT_REFRESH_SECRET === process.env.JWT_SECRET) {
    errors.push({
      variable: 'JWT_REFRESH_SECRET',
      message: 'JWT_REFRESH_SECRET must be different from JWT_SECRET (or leave it unset to use a derived key)'
    });
  }

  // If there are errors, print them all and exit
  if (errors.length > 0) {
    console.error('\n========================================');
    console.error('  ENVIRONMENT VALIDATION FAILED');
    console.error('========================================\n');

    for (const error of errors) {
      console.error(`  [ERROR] ${error.message}`);
    }

    console.error('\n----------------------------------------');
    console.error('  Please set the required environment variables');
    console.error('  See .env.production.example for reference');
    console.error('----------------------------------------\n');

    process.exit(1);
  }

  console.log(`Environment validation passed (MQTT_MODE=${mqttMode})`);
}

export function getEnvConfig() {
  const mqttMode = (process.env.MQTT_MODE || 'local') as 'local' | 'aws' | 'cloud';

  return {
    nodeEnv: process.env.NODE_ENV || 'development',
    isProduction: process.env.NODE_ENV === 'production',
    port: parseInt(process.env.PORT || '5000', 10),
    mongodbUri: process.env.MONGODB_URI!,
    jwtSecret: process.env.JWT_SECRET!,
    wifiEncryptionKey: process.env.WIFI_ENCRYPTION_KEY!,
    googleClientId: process.env.GOOGLE_CLIENT_ID!,
    frontendUrl: process.env.FRONTEND_URL!,
    mqttPort: parseInt(process.env.MQTT_PORT || '1883', 10),
    // MQTT mode
    mqttMode,
    mqttBrokerUrl: process.env.MQTT_BROKER_URL,
    mqttUsername: process.env.MQTT_USERNAME,
    mqttPassword: process.env.MQTT_PASSWORD,
    // AWS IoT Core (MQTT_MODE=aws only)
    awsRegion: process.env.AWS_REGION,
    awsIotEndpoint: process.env.AWS_IOT_ENDPOINT,
    awsIotCertPath: process.env.AWS_IOT_CERT_PATH,
    awsIotKeyPath: process.env.AWS_IOT_KEY_PATH,
    awsIotCaPath: process.env.AWS_IOT_CA_PATH
  };
}
