//! Command line helper using the same generator as the desktop application.
//! Run with `cargo run --example generator -- --help`.

use clap::Parser;

#[derive(clap::Parser)]
#[command(name = "keynest-generator", about = "牢坚果离线密码生成器")]
struct Arguments {
    #[command(subcommand)]
    command: Command,
}

#[derive(clap::Subcommand)]
enum Command {
    /// 按字符集生成均匀随机的强密码
    Random {
        #[arg(long, default_value_t = 20)]
        length: usize,
        #[arg(long, default_value_t = true, action = clap::ArgAction::Set)]
        upper: bool,
        #[arg(long, default_value_t = true, action = clap::ArgAction::Set)]
        lower: bool,
        #[arg(long, default_value_t = true, action = clap::ArgAction::Set)]
        digits: bool,
        #[arg(long, default_value_t = true, action = clap::ArgAction::Set)]
        symbols: bool,
    },
    /// 用固定前缀和网址信息组合规律密码（结果可复现）
    Pattern {
        #[arg(long)]
        prefix: String,
        #[arg(long)]
        url: String,
        #[arg(long, default_value_t = 6)]
        length: usize,
        #[arg(long, default_value = "domain")]
        source: String,
        #[arg(long, default_value_t = true, action = clap::ArgAction::Set)]
        avoid_ambiguous: bool,
        #[arg(long, default_value = "")]
        extra: String,
    },
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    use keynest::generator::{self, PatternOptions, PatternPolicy, RandomOptions, UrlSource};
    let args = Arguments::parse();
    let password = match args.command {
        Command::Random {
            length,
            upper,
            lower,
            digits,
            symbols,
        } => generator::generate_random(&RandomOptions {
            length,
            upper,
            lower,
            digits,
            symbols,
        })?,
        Command::Pattern {
            prefix,
            url,
            length,
            source,
            avoid_ambiguous,
            extra,
        } => {
            let source = match source.as_str() {
                "domain" => UrlSource::Domain,
                "host" => UrlSource::Host,
                "base" => UrlSource::Base,
                "subdomain" => UrlSource::Subdomain,
                "extension" => UrlSource::Extension,
                "path" => UrlSource::Path,
                _ => return Err(format!("不支持的网址来源：{source}").into()),
            };
            generator::generate_pattern(&PatternOptions {
                prefix,
                url,
                length,
                source,
                avoid_ambiguous,
                extra,
                policy: PatternPolicy::default(),
            })?
        }
    };
    println!("{}", password.expose());
    Ok(())
}
