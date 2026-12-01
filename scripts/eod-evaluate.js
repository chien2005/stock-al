const fs = require('node:fs');
const {walkForward} = require('../src/derivatives/eod/evaluation');
const input=process.argv[2];
const rows=input ? JSON.parse(fs.readFileSync(input,'utf8')) : [];
console.log(JSON.stringify(walkForward(rows),null,2));
