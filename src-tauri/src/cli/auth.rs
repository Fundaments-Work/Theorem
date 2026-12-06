//! `theorem auth`: Theorem Cloud Sync sign-in, beta coupon redemption, and E2EE key custody.

use super::*;

#[derive(Subcommand)]
pub(super) enum AuthCommand {
    /// Sign in via browser verification code (RFC 8628 Device Flow)
    Login {
        /// Device label shown in your account settings
        #[arg(long)]
        name: Option<String>,
        /// Print verification URL and user code without waiting for approval
        #[arg(long)]
        no_wait: bool,
    },
    /// Show Cloud Sync sign-in, key lock, and sequence status
    Status,
    /// Clear saved Cloud Sync tokens and local sync key on this device
    Logout,
    /// Redeem an invite or beta quota coupon code
    Coupon { code: String },
    /// Set up or unlock your zero-knowledge Cloud Sync passphrase / recovery key
    Key {
        #[command(subcommand)]
        command: AuthKeyCommand,
    },
}

#[derive(Subcommand)]
pub(super) enum AuthKeyCommand {
    /// Create a new encrypted sync key (prints your 24-word recovery phrase once)
    Setup {
        /// Passphrase (reads from THEOREM_SYNC_PASSPHRASE or stdin if omitted)
        #[arg(long)]
        passphrase: Option<String>,
        /// Rotate encryption key epoch (invalidates older server sync state)
        #[arg(long)]
        reset: bool,
    },
    /// Unlock your existing sync key on this device using passphrase or recovery words
    Unlock {
        /// Passphrase (reads from THEOREM_SYNC_PASSPHRASE or stdin if neither flag is set)
        #[arg(long)]
        passphrase: Option<String>,
        /// 24-word BIP-39 recovery phrase
        #[arg(long)]
        recovery: Option<String>,
    },
}

const AUTH_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

fn resolve_secret_input(
    flag: Option<String>,
    env_var: &str,
    prompt: &str,
) -> Result<String, String> {
    if let Some(val) = flag {
        let trimmed = val.trim().to_string();
        if !trimmed.is_empty() {
            return Ok(trimmed);
        }
    }
    if let Ok(env_val) = std::env::var(env_var) {
        let trimmed = env_val.trim().to_string();
        if !trimmed.is_empty() {
            return Ok(trimmed);
        }
    }
    eprint!("{prompt}");
    let _ = std::io::stderr().flush();
    let mut line = String::new();
    std::io::stdin()
        .read_line(&mut line)
        .map_err(|e| format!("failed to read input: {e}"))?;
    let trimmed = line.trim().to_string();
    if trimmed.is_empty() {
        return Err("empty input provided".to_string());
    }
    Ok(trimmed)
}

pub(super) fn run_auth(output: &Output, ctx: &Ctx, command: AuthCommand) -> i32 {
    match command {
        AuthCommand::Login { name, no_wait } => auth_login(output, ctx, name, no_wait),
        AuthCommand::Status => auth_status(output, ctx),
        AuthCommand::Logout => auth_logout(output, ctx),
        AuthCommand::Coupon { code } => auth_coupon(output, ctx, &code),
        AuthCommand::Key { command } => match command {
            AuthKeyCommand::Setup { passphrase, reset } => {
                auth_key_setup(output, ctx, passphrase, reset)
            }
            AuthKeyCommand::Unlock {
                passphrase,
                recovery,
            } => auth_key_unlock(output, ctx, passphrase, recovery),
        },
    }
}

fn auth_status(output: &Output, ctx: &Ctx) -> i32 {
    match crate::cloud_sync::cloud_status_in(ctx.dir(), &ctx.store) {
        Ok(status) => {
            if output.json {
                output.print_json(&status)
            } else if status.signed_in {
                println!(
                    "  {}: {} ({})",
                    output.dim("account"),
                    output.bold(status.email.as_deref().unwrap_or("signed in")),
                    output.dim(status.uid.as_deref().unwrap_or("?"))
                );
                println!(
                    "  {}: {} (epoch {})",
                    output.dim("sync key"),
                    if status.key_unlocked {
                        output.green("unlocked")
                    } else {
                        output.red("locked")
                    },
                    status.key_epoch
                );
                println!("  {}: {}", output.dim("cloud seq"), status.last_cloud_seq);
                if let Some(at) = &status.last_cloud_sync_at {
                    println!("  {}: {at}", output.dim("last sync"));
                }
                0
            } else {
                output.note("not signed in to Theorem Cloud Sync (run `theorem auth login`)");
                0
            }
        }
        Err(e) => output.error(&e),
    }
}

fn auth_login(output: &Output, ctx: &Ctx, name: Option<String>, no_wait: bool) -> i32 {
    let origin = crate::cloud_sync::resolve_api_origin();
    let device_name = name.unwrap_or_else(crate::device_name::system_device_name);
    let platform = std::env::consts::OS;

    let start = match block_on(|| {
        tokio::time::timeout(
            AUTH_REQUEST_TIMEOUT,
            crate::cloud_sync::start_device_login(&origin, &device_name, platform),
        )
    }) {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => return output.error(&e),
        Err(_) => return output.error("device sign-in request timed out"),
    };

    if no_wait {
        if output.json {
            return output.print_json(&start);
        }
        println!(
            "Open {} and enter code {}",
            output.bold(&start.verification_uri),
            output.green(&start.user_code)
        );
        return 0;
    }

    if !output.json {
        eprintln!(
            "Open {} in your browser and confirm code: {}",
            output.bold(&start.verification_uri),
            output.green(&start.user_code)
        );
        eprintln!("Waiting for approval...");
    }

    let deadline =
        std::time::Instant::now() + std::time::Duration::from_secs(start.expires_in.clamp(30, 900));
    let poll_interval = std::time::Duration::from_secs(start.interval.clamp(2, 15));

    while std::time::Instant::now() < deadline {
        std::thread::sleep(poll_interval);
        let dir = ctx.dir().to_path_buf();
        let store = ctx.store.clone();
        let origin_ref = origin.clone();
        let code_ref = start.device_code.clone();
        match block_on(move || async move {
            tokio::time::timeout(
                AUTH_REQUEST_TIMEOUT,
                crate::cloud_sync::poll_device_login(&dir, &store, &origin_ref, &code_ref),
            )
            .await
        }) {
            Ok(Ok(Some(creds))) => {
                if output.json {
                    return output.print_json(&serde_json::json!({
                        "signedIn": true,
                        "uid": creds.uid,
                        "deviceId": creds.device_id,
                    }));
                }
                println!("{} ({})", output.green("signed in"), output.dim(&creds.uid));
                return 0;
            }
            Ok(Ok(None)) => continue,
            Ok(Err(e)) => return output.error(&e),
            Err(_) => continue,
        }
    }

    output.error("device login expired before confirmation")
}

fn auth_logout(output: &Output, ctx: &Ctx) -> i32 {
    match crate::cloud_sync::logout_in(ctx.dir(), &ctx.store) {
        Ok(()) => {
            if output.json {
                output.print_json(&serde_json::json!({ "signedOut": true }))
            } else {
                println!("{}", output.green("signed out"));
                0
            }
        }
        Err(e) => output.error(&e),
    }
}

fn auth_coupon(output: &Output, ctx: &Ctx, code: &str) -> i32 {
    let origin = crate::cloud_sync::resolve_api_origin();
    let dir = ctx.dir().to_path_buf();
    let code = code.to_string();
    match block_on(move || async move {
        tokio::time::timeout(
            AUTH_REQUEST_TIMEOUT,
            crate::cloud_sync::redeem_coupon_in(&dir, &origin, &code),
        )
        .await
    }) {
        Ok(Ok(claims)) => {
            if output.json {
                output.print_json(&claims)
            } else {
                println!(
                    "{} (plan: {})",
                    output.green("coupon redeemed"),
                    claims["plan"].as_str().unwrap_or("active")
                );
                0
            }
        }
        Ok(Err(e)) => output.error(&e),
        Err(_) => output.error("coupon request timed out"),
    }
}

fn auth_key_setup(output: &Output, ctx: &Ctx, passphrase: Option<String>, reset: bool) -> i32 {
    let secret = match resolve_secret_input(
        passphrase,
        "THEOREM_SYNC_PASSPHRASE",
        "New sync passphrase: ",
    ) {
        Ok(s) => s,
        Err(e) => return output.error(&e),
    };
    let origin = crate::cloud_sync::resolve_api_origin();
    let dir = ctx.dir().to_path_buf();
    let store = ctx.store.clone();
    match block_on(move || async move {
        tokio::time::timeout(
            AUTH_REQUEST_TIMEOUT,
            crate::cloud_sync::setup_sync_key_in(&dir, &store, &origin, &secret, reset),
        )
        .await
    }) {
        Ok(Ok(res)) => {
            if output.json {
                output.print_json(&res)
            } else {
                println!(
                    "{} (epoch {})",
                    output.green("sync key initialized"),
                    res.key_epoch
                );
                println!(
                    "\nSave this 24-word recovery key in a safe place:\n  {}",
                    output.bold(&res.recovery_words)
                );
                0
            }
        }
        Ok(Err(e)) => output.error(&e),
        Err(_) => output.error("sync key setup timed out"),
    }
}

fn auth_key_unlock(
    output: &Output,
    ctx: &Ctx,
    passphrase: Option<String>,
    recovery: Option<String>,
) -> i32 {
    let (pw, rec) = if let Some(words) = recovery {
        (None, Some(words))
    } else {
        match resolve_secret_input(passphrase, "THEOREM_SYNC_PASSPHRASE", "Sync passphrase: ") {
            Ok(p) => (Some(p), None),
            Err(e) => return output.error(&e),
        }
    };
    let origin = crate::cloud_sync::resolve_api_origin();
    let dir = ctx.dir().to_path_buf();
    let store = ctx.store.clone();
    match block_on(move || async move {
        tokio::time::timeout(
            AUTH_REQUEST_TIMEOUT,
            crate::cloud_sync::unlock_sync_key_in(
                &dir,
                &store,
                &origin,
                pw.as_deref(),
                rec.as_deref(),
            ),
        )
        .await
    }) {
        Ok(Ok(epoch)) => {
            if output.json {
                output.print_json(&serde_json::json!({ "keyEpoch": epoch, "unlocked": true }))
            } else {
                println!("{} (epoch {epoch})", output.green("sync key unlocked"));
                0
            }
        }
        Ok(Err(e)) => output.error(&e),
        Err(_) => output.error("sync key unlock timed out"),
    }
}
