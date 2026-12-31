use super::{ArchiveError, Result};
use rusqlite::{Connection, TransactionBehavior};

const V1: &str = "
CREATE TABLE head(
    id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT NOT NULL, rev INTEGER NOT NULL,
    request TEXT, context TEXT NOT NULL, coverage TEXT NOT NULL
) STRICT;
CREATE TABLE source(
    id INTEGER PRIMARY KEY, realm TEXT NOT NULL, lane TEXT NOT NULL, locator BLOB NOT NULL,
    lineage TEXT NOT NULL, fingerprint BLOB, parser TEXT NOT NULL, status TEXT NOT NULL,
    rev INTEGER NOT NULL, UNIQUE(realm,lane,locator,lineage)
) STRICT;
CREATE TABLE unit(
    id INTEGER PRIMARY KEY, realm TEXT NOT NULL, authority TEXT NOT NULL, key BLOB NOT NULL,
    policy TEXT NOT NULL, rev INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN('active','zero','covered','held')),
    proof TEXT NOT NULL, checkpoint BLOB, UNIQUE(realm,authority,key)
) STRICT;
CREATE TABLE witness(
    src INTEGER REFERENCES source, u INTEGER REFERENCES unit, rev INTEGER NOT NULL,
    evidence TEXT NOT NULL, PRIMARY KEY(src,u)
) STRICT, WITHOUT ROWID;
CREATE INDEX witness_unit ON witness(u,src);
CREATE TABLE session(
    id INTEGER PRIMARY KEY, client TEXT NOT NULL, sid TEXT NOT NULL, project TEXT, label TEXT,
    metadata TEXT NOT NULL, rev INTEGER NOT NULL, UNIQUE(client,sid), UNIQUE(id,client)
) STRICT;
CREATE INDEX by_project ON session(label,id);
CREATE TABLE fact(
    u INTEGER NOT NULL REFERENCES unit, part INTEGER NOT NULL, client TEXT NOT NULL, s INTEGER,
    model TEXT NOT NULL, provider TEXT NOT NULL, day TEXT, zone TEXT, ts INTEGER, duration INTEGER,
    span_key BLOB, tokens INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
    cr INTEGER NOT NULL, cw INTEGER NOT NULL, unknown INTEGER NOT NULL, reasoning INTEGER NOT NULL,
    messages INTEGER NOT NULL, requests INTEGER, cost REAL NOT NULL, base_cost REAL,
    pricing TEXT NOT NULL, unpriced INTEGER NOT NULL, detail TEXT NOT NULL,
    PRIMARY KEY(u,part), FOREIGN KEY(s,client) REFERENCES session(id,client),
    CHECK(tokens=input+output+cr+cw+unknown),
    CHECK(min(input,output,cr,cw,unknown,reasoning,messages,unpriced,cost)>=0),
    CHECK(unpriced<=tokens AND (requests IS NULL OR requests>=0)),
    CHECK(client<>'reasonix' OR (s IS NULL AND messages=0))
) STRICT, WITHOUT ROWID;
CREATE INDEX by_day ON fact(day,client);
CREATE INDEX by_session ON fact(s,day);
CREATE INDEX by_model ON fact(model,provider,day);
CREATE TABLE legacy(
    digest BLOB NOT NULL, locator TEXT NOT NULL, payload BLOB NOT NULL,
    disposition TEXT NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY(digest,locator)
) STRICT, WITHOUT ROWID;
CREATE VIEW counted AS SELECT f.* FROM fact f JOIN unit a ON a.id=f.u WHERE a.state='active';
INSERT INTO head VALUES(1,lower(hex(randomblob(16))),0,NULL,'{}','not_scanned');
";

const MIGRATIONS: &[&str] = &[V1];

pub(super) fn version(conn: &Connection) -> Result<usize> {
    let version: i64 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if !(0..=MIGRATIONS.len() as i64).contains(&version) {
        return Err(ArchiveError::UnsupportedSchema(version));
    }
    Ok(version as usize)
}

pub(super) fn migrate(conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for (index, sql) in MIGRATIONS.iter().enumerate().skip(version(&tx)?) {
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", index + 1)?;
    }
    tx.commit()?;
    Ok(())
}
