const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

for (const mode of ["production", "demo"])
  test(mode + " provisioning uses the current schema and preserves existing assignments", () => {
    const dir = fs.mkdtempDisposableSync("/tmp/church-registration-");
    const layout = [
      {
        module: "membership",
        name: "people",
        indexes: [],
        columns: [
          { name: "id", kind: "char", pk: true },
          { name: "churchId", kind: "char" },
        ],
      },
    ];
    const file = path.join(dir.path, "layout.json");
    fs.writeFileSync(file, JSON.stringify(layout));
    try {
      const result = spawnSync(
        process.execPath,
        [
          "-e",
          `
      const assert=require("node:assert/strict"), {DatabaseSync}=require("node:sqlite");
      const {execute}=require("./store.cjs"), life=require("./lifecycle.cjs");
      const layout=life.configuredLayout(process.env.STORE_LAYOUT);
      const root=process.env.STORE_DIR+"/", church="REG00000001", old="REG00000002";
      const prod=process.env.STORE_BACKUP_STAGE==="production";
      const create={op:"create",church,...(prod?{}:{layout})};
      (async()=>{
        if(prod){
          assert((await execute({op:"health"})).canonicalCreate);
          await assert.rejects(execute(create));
          await assert.rejects(execute({...create,layout},true));
          for (const id of ["Hchi650pfrH","2ZSd14aDYE4"]) await assert.rejects(execute({...create,church:id},true));
        }
        assert((await execute(create,true)).ok);
        await assert.rejects(execute(create,true));
        for(const [id,change,reason] of [
          ["REG00000003","ALTER TABLE membership_people ADD COLUMN extra TEXT",/Unexpected database schema/],
          ["REG00000004","UPDATE schema_migrations SET name='wrong'",/migration history/],
          ["REG00000005","UPDATE manifest SET church='REG00000006'",/Church mismatch/],
          ["REG00000007","CREATE TABLE unexpected(id INTEGER)",/Unexpected database objects/]
        ]){
          assert((await execute({...create,church:id},true)).ok);
          const db=new DatabaseSync(root+id+".sqlite");
          db.exec(change);
          db.close();
          await assert.rejects(execute({op:"query",module:"membership",church:id,sql:"SELECT id FROM people",args:[]},true),reason);
        }
        for(const id of [church,old]){
          const db=new DatabaseSync(root+id+".sqlite");
          if(id===old){
            db.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
            db.prepare("INSERT INTO manifest VALUES (?,?)").run(id, JSON.stringify(layout));
            life.createTables(db,id,layout,1);
            life.initializeSchema(db,life.schemaMigrations.slice(0,1));
          }
          const write=()=>execute({op:"query",module:"membership",church:id,sql:"INSERT INTO people(id,churchId) VALUES (?,?)",args:["person",id]},true);
          if(prod && id===old) await assert.rejects(write(),/baseline/);
          else {
            await write();
            assert.equal(db.prepare("SELECT churchId FROM "+(id===old?"people":"membership_people")).get().churchId,id);
          }
          assert.equal(db.prepare("PRAGMA page_size").get().page_size,id===old?4096:2048);
          assert.equal(life.verify(db,id).version,id===old?1:2);
          db.close();
        }
      })().catch(err=>{console.error(err);process.exitCode=1});
    `,
        ],
        {
          cwd: __dirname,
          encoding: "utf8",
          env: {
            STORE_DIR: dir.path,
            STORE_LAYOUT: file,
            STORE_BACKUP_STAGE: mode,
            STORE_CANONICAL_CREATE: String(mode === "production"),
          },
        },
      );
      assert.equal(result.status, 0, result.stderr);
    } finally {
      dir.remove();
    }
  });
