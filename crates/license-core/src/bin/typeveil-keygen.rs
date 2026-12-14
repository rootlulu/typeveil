use base64::Engine;
use ed25519_dalek::SigningKey;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use typeveil_license_core::{
    current_unix_secs, format_epoch_day, normalize_machine_code, sign_activation_code,
    unix_to_epoch_day, verify_activation_code_with_key,
};

fn load_signing_key(path: &Path) -> Result<SigningKey, String> {
    let raw_text = fs::read_to_string(path)
        .map_err(|e| format!("无法读取私钥文件 {}: {e}", path.display()))?;
    let trimmed = raw_text.trim();
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(trimmed)
        .or_else(|_| base64::engine::general_purpose::STANDARD.decode(trimmed))
        .map_err(|_| "私钥文件格式无效（应为 Base64 编码的 32 字节 Ed25519 种子）".to_string())?;
    let seed: [u8; 32] = bytes
        .try_into()
        .map_err(|_| "私钥长度错误（应为 32 字节）".to_string())?;
    Ok(SigningKey::from_bytes(&seed))
}

fn generate_nonce() -> Result<u32, String> {
    let mut buf = [0u8; 4];
    getrandom::fill(&mut buf).map_err(|e| format!("生成随机序列号失败: {e}"))?;
    let v = u32::from_le_bytes(buf);
    Ok(if v == 0 { 1 } else { v })
}

fn cmd_init(out_path: &Path) -> Result<(), String> {
    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
        }
    }
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(|e| format!("生成安全随机私钥失败: {e}"))?;
    let sk = SigningKey::from_bytes(&seed);
    let pk = sk.verifying_key().to_bytes();

    let encoded_sk = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(seed);
    let mut open_opts = OpenOptions::new();
    open_opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.mode(0o600);
    }
    let mut file = open_opts.open(out_path).map_err(|e| {
        if e.kind() == io::ErrorKind::AlreadyExists {
            format!(
                "私钥文件已存在：{}（为防误覆盖已发出的授权密钥，请先手动备份/移走）",
                out_path.display()
            )
        } else {
            format!("创建私钥文件失败: {e}")
        }
    })?;
    if let Err(e) = file
        .write_all(format!("{encoded_sk}\n").as_bytes())
        .and_then(|_| file.sync_all())
    {
        drop(file);
        let _ = fs::remove_file(out_path);
        return Err(format!("写入私钥失败: {e}"));
    }

    let pk_rust: Vec<String> = pk.iter().map(|b| format!("0x{b:02X}")).collect();
    let pk_hex: String = pk.iter().map(|b| format!("{b:02x}")).collect();
    println!("✅ 已生成 Ed25519 卖家私钥：{}", out_path.display());
    println!("⚠️  请妥善离线备份私钥文件，绝不要提交到 Git 或发给买家！\n");
    println!("公钥 Hex：{pk_hex}");
    println!("将下面常量复制到 crates/license-core/src/lib.rs：\n");
    println!("pub const LICENSE_PUBLIC_KEY: [u8; 32] = [");
    for chunk in pk_rust.chunks(8) {
        println!("    {},", chunk.join(", "));
    }
    println!("];");
    Ok(())
}

fn append_issue_log(
    log_path: &Path,
    machine_code: &str,
    license_id: &str,
    expire_date: &str,
    buyer_note: &str,
    code: &str,
) {
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    if let Ok(mut file) = opts.open(log_path) {
        let need_header = file.metadata().map(|m| m.len() == 0).unwrap_or(false);
        if need_header {
            let _ = writeln!(
                file,
                "issued_unix,machine_code,license_id,expire_date,note,activation_code"
            );
        }
        let safe_note = buyer_note.replace([',', '\r', '\n'], " ");
        let _ = writeln!(
            file,
            "{},{},{},{},{},{}",
            current_unix_secs(),
            machine_code,
            license_id,
            expire_date,
            safe_note,
            code
        );
    }
}

fn issue_one(
    key_path: &Path,
    machine_raw: &str,
    days: u32,
    buyer_note: &str,
    log_path: Option<&Path>,
) -> Result<(String, String, String, String), String> {
    let sk = load_signing_key(key_path)?;
    let machine_code = normalize_machine_code(machine_raw)?;
    let expire_day = if days == 0 {
        0u16
    } else {
        let today = unix_to_epoch_day(current_unix_secs());
        today.saturating_add(u16::try_from(days).unwrap_or(u16::MAX))
    };
    let nonce = generate_nonce()?;
    let (code, license_id) = sign_activation_code(&sk, &machine_code, expire_day, nonce)?;
    let expire_date = format_epoch_day(expire_day);

    let pk = sk.verifying_key().to_bytes();
    verify_activation_code_with_key(&pk, &code, &machine_code, current_unix_secs())?;

    if let Some(lp) = log_path {
        append_issue_log(lp, &machine_code, &license_id, &expire_date, buyer_note, &code);
    }
    Ok((machine_code, license_id, expire_date, code))
}

fn resolve_default_key_path() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sibling = dir.join("seller-private.key");
            if sibling.exists() {
                return sibling;
            }
        }
    }
    let secrets_key = PathBuf::from(".secrets/seller-private.key");
    if secrets_key.exists() {
        return secrets_key;
    }
    PathBuf::from("seller-private.key")
}

fn run_interactive(key_path: &Path) {
    println!("================================================");
    println!("       Typeveil 离线激活码生成器 (卖家专用)       ");
    println!("================================================");
    println!("私钥路径：{}\n", key_path.display());

    if let Err(e) = load_signing_key(key_path) {
        eprintln!("❌ {e}");
        eprintln!("请确认 seller-private.key 与本程序在同一目录。");
        print!("\n按回车键退出...");
        let _ = io::stdout().flush();
        let mut dummy = String::new();
        let _ = io::stdin().read_line(&mut dummy);
        std::process::exit(1);
    }

    let log_path = key_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .join("issued-licenses.csv");

    loop {
        print!("请输入买家机器码（例如 A7F2-9C1B-4D0E-83B1，输入 q 退出）: ");
        let _ = io::stdout().flush();
        let mut machine_input = String::new();
        if io::stdin().read_line(&mut machine_input).is_err() {
            break;
        }
        let trimmed = machine_input.trim();
        if trimmed.eq_ignore_ascii_case("q") || trimmed.eq_ignore_ascii_case("exit") {
            break;
        }
        if trimmed.is_empty() {
            continue;
        }

        print!("有效期天数（直接回车 = 永久授权，输入数字如 365 = 365天）: ");
        let _ = io::stdout().flush();
        let mut days_input = String::new();
        let _ = io::stdin().read_line(&mut days_input);
        let days_trim = days_input.trim();
        let days: u32 = if days_trim.is_empty() {
            0
        } else {
            match days_trim.parse::<u32>() {
                Ok(n) => n,
                Err(_) => {
                    eprintln!("❌ 天数格式无效，请输入非负整数或直接回车。\n");
                    continue;
                }
            }
        };

        print!("买家备注（可选，直接回车跳过，仅写入本地发码记录）: ");
        let _ = io::stdout().flush();
        let mut note_input = String::new();
        let _ = io::stdin().read_line(&mut note_input);

        match issue_one(key_path, trimmed, days, note_input.trim(), Some(&log_path)) {
            Ok((mid, lic_id, exp, code)) => {
                println!("\n------------------------------------------------");
                println!("绑定机器码：{mid}");
                println!("唯一编号  ：{lic_id}");
                println!("有效期至  ：{exp}");
                println!("激活码（完整复制发给买家）：\n\n{code}\n");
                println!("已记录至：{}", log_path.display());
                println!("------------------------------------------------\n");
            }
            Err(e) => {
                eprintln!("\n❌ 生成失败：{e}\n");
            }
        }
    }
}

fn print_usage() {
    println!("Typeveil 离线激活码生成器");
    println!("用法：");
    println!("  typeveil-keygen                                         进入交互式发码模式（双击可用）");
    println!("  typeveil-keygen init --out <private.key>                生成新的 Ed25519 密钥对");
    println!("  typeveil-keygen generate --machine <CODE> [--key <file>] [--days <N>] [--note <text>]");
    println!("  typeveil-keygen verify --machine <CODE> --code <TV1-...> [--key <file>]");
}

struct GenerateArgs {
    key_path: PathBuf,
    machine: String,
    days: u32,
    note: String,
    no_log: bool,
}

fn parse_generate_args(args: &[String], default_key: PathBuf) -> Result<GenerateArgs, String> {
    let mut key_path = default_key;
    let mut machine = String::new();
    let mut days: u32 = 0;
    let mut note = String::new();
    let mut no_log = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--key" => {
                let val = args.get(i + 1).ok_or_else(|| "参数 --key 缺少值".to_string())?;
                key_path = PathBuf::from(val);
                i += 2;
            }
            "--machine" | "-m" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| format!("参数 {} 缺少买家机器码", args[i]))?;
                machine = val.clone();
                i += 2;
            }
            "--days" | "-d" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| format!("参数 {} 缺少有效期天数", args[i]))?;
                days = val
                    .parse::<u32>()
                    .map_err(|_| "--days 必须是非负整数".to_string())?;
                i += 2;
            }
            "--note" => {
                let val = args.get(i + 1).ok_or_else(|| "参数 --note 缺少值".to_string())?;
                note = val.clone();
                i += 2;
            }
            "--no-log" => {
                no_log = true;
                i += 1;
            }
            other => {
                return Err(format!("未知参数: {other}"));
            }
        }
    }
    if machine.is_empty() {
        return Err("请传入 --machine <买家机器码>".to_string());
    }
    Ok(GenerateArgs {
        key_path,
        machine,
        days,
        note,
        no_log,
    })
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        let key_path = resolve_default_key_path();
        run_interactive(&key_path);
        return;
    }

    match args[0].as_str() {
        "-h" | "--help" | "help" => print_usage(),
        "init" => {
            let mut out = PathBuf::from(".secrets/seller-private.key");
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--out" {
                    let Some(val) = args.get(i + 1) else {
                        eprintln!("错误：参数 --out 缺少文件路径");
                        std::process::exit(1);
                    };
                    out = PathBuf::from(val);
                    i += 2;
                } else {
                    eprintln!("错误：未知参数 {}", args[i]);
                    std::process::exit(1);
                }
            }
            if let Err(e) = cmd_init(&out) {
                eprintln!("错误：{e}");
                std::process::exit(1);
            }
        }
        "generate" | "gen" => {
            let parsed = match parse_generate_args(&args[1..], resolve_default_key_path()) {
                Ok(p) => p,
                Err(e) => {
                    eprintln!("错误：{e}");
                    std::process::exit(1);
                }
            };
            let log_path = parsed
                .key_path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."))
                .join("issued-licenses.csv");
            match issue_one(
                &parsed.key_path,
                &parsed.machine,
                parsed.days,
                &parsed.note,
                if parsed.no_log { None } else { Some(&log_path) },
            ) {
                Ok((mid, lic_id, exp, code)) => {
                    println!("machine_code={mid}");
                    println!("license_id={lic_id}");
                    println!("expire_date={exp}");
                    println!("activation_code={code}");
                }
                Err(e) => {
                    eprintln!("错误：{e}");
                    std::process::exit(1);
                }
            }
        }
        "verify" => {
            let mut key_path = resolve_default_key_path();
            let mut machine = String::new();
            let mut code = String::new();
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--key" => {
                        let Some(val) = args.get(i + 1) else {
                            eprintln!("错误：参数 --key 缺少值");
                            std::process::exit(1);
                        };
                        key_path = PathBuf::from(val);
                        i += 2;
                    }
                    "--machine" | "-m" => {
                        let Some(val) = args.get(i + 1) else {
                            eprintln!("错误：参数 {} 缺少值", args[i]);
                            std::process::exit(1);
                        };
                        machine = val.clone();
                        i += 2;
                    }
                    "--code" | "-c" => {
                        let Some(val) = args.get(i + 1) else {
                            eprintln!("错误：参数 {} 缺少值", args[i]);
                            std::process::exit(1);
                        };
                        code = val.clone();
                        i += 2;
                    }
                    other => {
                        eprintln!("错误：未知参数 {other}");
                        std::process::exit(1);
                    }
                }
            }
            let sk = match load_signing_key(&key_path) {
                Ok(k) => k,
                Err(e) => {
                    eprintln!("错误：{e}");
                    std::process::exit(1);
                }
            };
            let pk = sk.verifying_key().to_bytes();
            match verify_activation_code_with_key(&pk, &code, &machine, current_unix_secs()) {
                Ok(v) => {
                    println!(
                        "VALID license_id={} expire_date={}",
                        v.license_id, v.expire_date
                    );
                }
                Err(e) => {
                    eprintln!("INVALID: {e}");
                    std::process::exit(1);
                }
            }
        }
        _ => {
            print_usage();
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vec_s(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn parse_generate_args_rejects_typos_and_missing_flag_values() {
        let def = PathBuf::from("seller-private.key");
        let ok = parse_generate_args(
            &vec_s(&["--machine", "A7F2-9C1B-4D0E-83B1", "--days", "365", "--no-log"]),
            def.clone(),
        )
        .unwrap();
        assert_eq!(ok.days, 365);
        assert!(ok.no_log);

        assert!(parse_generate_args(
            &vec_s(&["--machine", "A7F2-9C1B-4D0E-83B1", "--day", "365"]),
            def.clone(),
        )
        .is_err());
        assert!(parse_generate_args(
            &vec_s(&["--machine", "A7F2-9C1B-4D0E-83B1", "--days"]),
            def,
        )
        .is_err());
    }
}
