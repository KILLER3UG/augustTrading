//! `august-cli`: August's desk from a shell.
//!
//! Live (the desktop app open, Agent access on):
//!   status | where | doctor | tools [name] | call <tool> [json|k=v…]
//!   batch <file.json|-> [--parallel]
//!   analyze <SYMBOL> [--interval 1h | --tf 4h,1h,15m] [--setup <kind>]   (setup replays the shortest tf)
//!   signals | ask "<message>" | read [n]
//!   watch-trades [--profile <name>|all] [--symbol <SYM>] [--since <seq>] [--timeout-min <n>] [--stream]
//!                                        waits for the next event of an open paper trade
//! Headless public market (the app may be closed, no API key):
//!   market <SYMBOL> [--interval 1h] [--bars 200] [--out file.json]
//!   derivatives <SYMBOL>                 funding, open interest, crowding, Bybit and OKX
//!   scan <SYM,SYM,…> [--interval 1h] [--setup <kind>]
//!   watch <SYMBOL> --above <p> | --below <p> [--close] [--interval 15m] [--every <s>] [--timeout-min <n>]
//!                                        waits; exit 0 met, 3 not met in time; places no order
//! Offline (the app may be closed):
//!   quant replay (--candles <f> | --live --symbol <SYM>) --setup <kind>
//!   quant indicators (--candles <f> | --live --symbol <SYM>)
//!   quant structure (--candles <f> | --live --symbol <SYM> [--interval 1h | --tf 4h,1h,15m])
//!   quant csv-import <fills.csv> | quant resolve-signal --input <f> | quant csmf-gate --input <f|->
//!   quant amt-snapshot --symbol <SYM> [--tf-setup 30m] [--tf-trigger 15m]
//!                       [--streak-wins n] [--streak-losses n] [--json]
//!   quant trade-math --entry <p> --stop <p> --tp <p[,p…]> [--direction Long|Short]
//!                    [--equity <n>] [--risk-pct <n>] [--risk-usd <n>] [--leverage <n>]
//!                    [--candles <f> | --live --symbol <SYM>]
//!   store list [prefix] | store read <key>   (credential keys are refused)
//!
//! Flags: --json, --agent <name>, --session <id>, --symbol <SYM>,
//! --session-id <id>, --timeout-ms <n>. Exit 0 ok, 1 error or refusal,
//! 2 a HELD commit, 3 a watch that ran out of time.

mod args;
mod desk;
mod market;
mod offline;
mod watch_trades;

use std::process::ExitCode;

use serde_json::Value;

use august_cli::discovery::DiscoveryEnv;
use august_cli::rpc::LiveDesk;

use args::Args;

const USAGE: &str = "usage: august-cli <status|where|doctor|tools [name]|call <tool> [json|key=value…]|batch <file|-> [--parallel]|analyze <SYMBOL> [--interval 1h|--tf 4h,1h,15m] [--setup kind]|signals|watch-trades [--profile name|all] [--symbol SYM] [--since seq] [--timeout-min n] [--stream]|ask \"<message>\" [--chat id|--bot name|--new-chat] [--full-analysis]|read [n] [--session-id id]>\n       august-cli market <SYMBOL> [--interval 1h] [--bars 200] [--out file.json]\n       august-cli derivatives <SYMBOL>\n       august-cli scan <SYM,SYM,…> [--interval 1h] [--setup kind]\n       august-cli watch <SYMBOL> --above p|--below p [--close] [--interval 15m] [--every s] [--timeout-min n]\n       august-cli quant <replay (--candles f|--live --symbol SYM) --setup kind|csv-import f|indicators (--candles f|--live --symbol SYM)|structure (--candles f|--live --symbol SYM [--tf 4h,1h])|resolve-signal --input f|csmf-gate --input f|trade-math --entry p --stop p --tp p[,p…]|amt-snapshot --symbol SYM [--tf-setup 30m] [--tf-trigger 15m] [--streak-wins n] [--streak-losses n]>\n       august-cli store <list [prefix]|read key>\nflags: --json --parallel --live --stream --agent name --session id --profile name --symbol SYM --since seq --interval tf --bars n --out file --session-id id --timeout-ms n --tf-setup tf --tf-trigger tf --streak-wins n --streak-losses n";

/// One run of the command line. Each command prints its answer and returns the exit code.
struct Cli {
    args: Args,
    env: DiscoveryEnv,
    desk: LiveDesk,
    agent: String,
    session: String,
    as_json: bool,
}

impl Cli {
    fn new(args: Args) -> Self {
        let setting = |flag: &str, variable: &str, default: &str| {
            args.flag(flag)
                .map(str::to_owned)
                .or_else(|| std::env::var(variable).ok())
                .unwrap_or_else(|| default.into())
        };
        let env = DiscoveryEnv::from_process();
        let agent = setting("agent", "AUGUST_AGENT_NAME", "august-cli");
        let session = setting("session", "AUGUST_SESSION", "cli");
        let desk = LiveDesk::new(env.clone(), agent.clone());
        let as_json = args.has("json");
        Cli { args, env, desk, agent, session, as_json }
    }

    fn run(&self) -> Result<u8, String> {
        match self.args.word(0).unwrap_or("") {
            "where" => self.find(),
            "status" => self.status(),
            "doctor" => self.doctor(),
            "tools" => self.tools(),
            "call" => self.call(),
            "batch" => self.batch(),
            "analyze" => self.analyze(),
            "signals" => self.signals(),
            "watch-trades" => self.watch_trades(),
            "ask" => self.ask(),
            "read" => self.read(),
            "market" => self.market(),
            "derivatives" => self.derivatives(),
            "scan" => self.scan(),
            "watch" => self.watch(),
            "quant" => self.quant(),
            "store" => self.store(),
            "" | "help" | "--help" => {
                println!("{USAGE}");
                Ok(0)
            }
            other => Err(format!("unknown command \"{other}\"\n{USAGE}")),
        }
    }
}

fn print(value: &Value) {
    match value {
        Value::String(text) => println!("{text}"),
        other => println!("{}", serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string())),
    }
}

/// The text under `key`, or an empty one.
fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}

fn main() -> ExitCode {
    match Cli::new(Args::parse(std::env::args().skip(1).collect())).run() {
        Ok(code) => ExitCode::from(code),
        Err(error) => {
            eprintln!("august: {error}");
            ExitCode::from(1)
        }
    }
}
