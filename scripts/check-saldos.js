#!/usr/bin/env node
'use strict';
/* O SALDO DA CONTA TEM QUE BATER COM O EXTRATO DO BANCO.
 *
 * Em 04/12/2026 cinco contas foram amarradas a extratos reais pela primeira
 * vez, ao centavo, num mês inteiro. A conta de saldo tinha TRÊS defeitos, e os
 * três só aparecem nessa conferência — para dar "uma ideia do saldo", que era
 * o uso de antes, ela funcionava:
 *
 *   1. somava `l.valor`, o BRUTO. Retenção é imposto que o cliente recolhe no
 *      lugar da empresa: sai da nota e nunca passa pela conta. O saldo subia
 *      pelo valor retido — R$ 442,80 na Cresol, R$ 2.214,00 no BB.
 *
 *   2. caminhava por `l.data`, a COMPETÊNCIA. O câmbio BMH-017 tem data 29/10 e
 *      só liquidou em 17/11: o dinheiro somava em outubro, num mês em que o
 *      banco não o viu, e faltava em novembro. R$ 158.353,28 nas duas pontas.
 *
 *   3. (sem conserto possível no código, fica como contrato) o saldo lê
 *      `conta`, não `contaPagamento`. Quem pagou de fato tem que estar em
 *      `conta`, senão o extrato nunca fecha.
 *
 * Nenhum dos três dá erro. Nenhum aparece em tela vermelha. Eles só produzem um
 * número errado com cara de certo — que é o pior defeito que um sistema de
 * dinheiro pode ter. Este arquivo existe pra que não voltem calados.
 */
const fs = require('fs');
const path = require('path');

const raiz = path.join(__dirname, '..');
const fonte = fs.readFileSync(path.join(raiz, 'index.html'), 'utf8');

/* Pega a função pelo nome e vai até a chave que fecha. Contar chaves basta
   aqui: estas funções não têm string nem comentário com chave solta, e se um
   dia tiverem, o `new Function` abaixo quebra o deploy em vez de passar. */
function extrair(nome){
  const i = fonte.indexOf('function ' + nome + '(');
  if(i < 0) throw new Error('não achei a função ' + nome + ' no index.html');
  let nivel = 0, dentro = false;
  for(let j = i; j < fonte.length; j++){
    const c = fonte[j];
    if(c === '{'){ nivel++; dentro = true; }
    else if(c === '}'){ nivel--; if(dentro && nivel === 0) return fonte.slice(i, j + 1); }
  }
  throw new Error('função ' + nome + ' não fecha');
}

const ALVOS = ['_extRetTotal', '_extValorCaixa', '_dispoDataCaixa',
               'dispoMovimentacoes', 'dispoMovimentacoesApos'];

let movimentacoes, movimentacoesApos;
const estado = { lancamentos: [] };
const proprias = new Set();

try {
  const corpo = ALVOS.map(extrair).join('\n')
    + '\nreturn { dispoMovimentacoes, dispoMovimentacoesApos };';
  const fabrica = new Function('extratoData', '_dispoEhContaPropria', corpo);
  const api = fabrica(estado, nome => proprias.has(nome));
  movimentacoes     = api.dispoMovimentacoes;
  movimentacoesApos = api.dispoMovimentacoesApos;
} catch(e) {
  console.error('não consegui carregar a conta de saldo do index.html: ' + e.message);
  process.exit(1);
}

let falhas = 0;
function caso(nome, lancamentos, contasProprias, executa, esperado){
  estado.lancamentos = lancamentos;
  proprias.clear();
  (contasProprias || []).forEach(c => proprias.add(c));
  let obtido;
  try { obtido = executa(); }
  catch(e) { obtido = 'erro: ' + e.message; }
  const bate = Math.abs((typeof obtido === 'number' ? obtido : NaN) - esperado) < 0.005;
  if(!bate){
    falhas++;
    console.error('FALHA · ' + nome + '\n        esperado ' + esperado.toFixed(2)
                  + ', obtido ' + (typeof obtido === 'number' ? obtido.toFixed(2) : obtido));
  }
}

const CC  = '001 · Banco do Brasil · 122499-9';
const CDB = 'Banco do Brasil · CDB';
const nov = () => movimentacoes(CC, '2026-11', '2026-11');

// 1 · RETENÇÃO · o caixa anda com o líquido, nunca com o bruto.
caso('ganho com retenção entra pelo líquido',
  [{ id:1, data:'2026-11-20', dataPagamento:'2026-11-24', status:'pago', tipo:'ganho',
     conta:CC, valor:7200, retencoes:[{valor:46.80},{valor:216},{valor:108},{valor:72}] }],
  [], nov, 6757.20);

caso('gasto sem retenção continua inteiro',
  [{ id:1, data:'2026-11-10', dataPagamento:'2026-11-10', status:'pago', tipo:'gasto',
     conta:CC, valor:1412.24 }],
  [], nov, -1412.24);

caso('retenção maior que a nota não vira entrada negativa',
  [{ id:1, data:'2026-11-20', dataPagamento:'2026-11-20', status:'pago', tipo:'ganho',
     conta:CC, valor:100, retencoes:[{valor:500}] }],
  [], nov, 0);

// 2 · DATA · o saldo anda na baixa, não na competência.
caso('recebido em novembro conta em novembro, não na competência de outubro',
  [{ id:1, data:'2026-10-29', dataPagamento:'2026-11-17', status:'pago', tipo:'ganho',
     conta:CC, valor:158353.28 }],
  [], nov, 158353.28);

caso('e não conta duas vezes: em outubro ele não está',
  [{ id:1, data:'2026-10-29', dataPagamento:'2026-11-17', status:'pago', tipo:'ganho',
     conta:CC, valor:158353.28 }],
  [], () => movimentacoes(CC, '2026-10', '2026-10'), 0);

caso('lançamento migrado, pago e sem baixa, cai na própria data',
  [{ id:1, data:'2026-11-05', status:'pago', tipo:'gasto', conta:CC, valor:93.10 }],
  [], nov, -93.10);

// 3 · STATUS · compromisso agendado é dívida com data, não dinheiro que saiu.
caso('pendente não mexe no saldo',
  [{ id:1, data:'2026-11-05', status:'pendente', tipo:'gasto', conta:CC, valor:5000 }],
  [], nov, 0);

// 4 · TRANSFERÊNCIA · sai da origem sempre; entra só em conta nossa.
caso('transferência sai da origem',
  [{ id:1, data:'2026-11-17', dataPagamento:'2026-11-17', status:'pago', tipo:'transferencia',
     conta:CC, contraparte:CDB, valor:30000 }],
  [CC, CDB], nov, -30000);

caso('e entra no destino quando o destino é conta nossa',
  [{ id:1, data:'2026-11-17', dataPagamento:'2026-11-17', status:'pago', tipo:'transferencia',
     conta:CDB, contraparte:CC, valor:30000 }],
  [CC, CDB], nov, 30000);

caso('mas PIX pra gente de fora não credita conta nenhuma',
  [{ id:1, data:'2026-11-19', dataPagamento:'2026-11-19', status:'pago', tipo:'transferencia',
     conta:CDB, contraparte:'FULANO DE TAL', valor:80000 }],
  [CC, CDB], nov, 0);

// 5 · CONTA · gasto só pesa na conta que pagou.
caso('gasto de outra conta não entra aqui',
  [{ id:1, data:'2026-11-13', dataPagamento:'2026-11-13', status:'pago', tipo:'gasto',
     conta:'336 · C6 Bank · Conta Corrente', valor:298.96 }],
  [], nov, 0);

// 6 · ÂNCORA POR DIA · o saldo informado já inclui o dia dele.
caso('o dia da âncora não é somado de novo',
  [{ id:1, data:'2026-03-15', dataPagamento:'2026-03-15', status:'pago', tipo:'gasto',
     conta:CC, valor:1000 },
   { id:2, data:'2026-03-16', dataPagamento:'2026-03-16', status:'pago', tipo:'gasto',
     conta:CC, valor:250 }],
  [], () => movimentacoesApos(CC, '2026-03-15', '2026-03'), -250);

caso('baixa datada depois de hoje fica fora do saldo de hoje',
  [{ id:1, data:'2026-11-01', dataPagamento:'2026-11-28', status:'pago', tipo:'gasto',
     conta:CC, valor:777 }],
  [], () => movimentacoesApos(CC, '2026-10-31', '2026-11', '2026-11-20'), 0);

// 7 · O MÊS INTEIRO · o caso real de novembro/2026, de ponta a ponta.
caso('novembro do BB fecha em -66.002,48 como no extrato',
  [{ id:1,  data:'2026-11-03', dataPagamento:'2026-11-03', status:'pago', tipo:'transferencia',
     conta:CC, contraparte:'336 · C6 Bank · Conta Corrente', valor:150000 },
   { id:2,  data:'2026-10-29', dataPagamento:'2026-11-17', status:'pago', tipo:'ganho',
     conta:CC, valor:158353.28 },
   { id:3,  data:'2026-11-20', dataPagamento:'2026-11-24', status:'pago', tipo:'ganho',
     conta:CC, valor:36000, retencoes:[{valor:234},{valor:1080},{valor:540},{valor:360}] },
   { id:4,  data:'2026-11-26', dataPagamento:'2026-11-30', status:'pago', tipo:'ganho',
     conta:CC, valor:64142.99 },
   { id:5,  data:'2026-11-17', dataPagamento:'2026-11-17', status:'pago', tipo:'transferencia',
     conta:CC, contraparte:'085 · Únilos · 50762-8', valor:30000 },
   { id:6,  data:'2026-11-19', dataPagamento:'2026-11-19', status:'pago', tipo:'transferencia',
     conta:CC, contraparte:'336 · C6 Bank · Conta Corrente', valor:80000 },
   { id:7,  data:'2026-11-22', dataPagamento:'2026-11-23', status:'pago', tipo:'gasto',
     conta:CC, valor:35465.16 },
   { id:8,  data:'2026-11-09', dataPagamento:'2026-11-09', status:'pago', tipo:'gasto',
     conta:CC, valor:2923.88 },
   { id:9,  data:'2026-11-09', dataPagamento:'2026-11-09', status:'pago', tipo:'gasto',
     conta:CC, valor:2833.48 },
   { id:10, data:'2026-11-09', dataPagamento:'2026-11-09', status:'pago', tipo:'gasto',
     conta:CC, valor:2542.84 },
   { id:11, data:'2026-11-03', dataPagamento:'2026-11-10', status:'pago', tipo:'gasto',
     conta:CC, valor:5781.31 },
   { id:12, data:'2026-11-13', dataPagamento:'2026-11-10', status:'pago', tipo:'gasto',
     conta:CC, valor:1412.24 },
   { id:13, data:'2026-11-22', dataPagamento:'2026-11-23', status:'pago', tipo:'gasto',
     conta:CC, valor:4884.15 },
   { id:14, data:'2026-11-05', dataPagamento:'2026-11-05', status:'pago', tipo:'gasto',
     conta:CC, valor:93.10 },
   { id:15, data:'2026-11-26', dataPagamento:'2026-11-24', status:'pago', tipo:'gasto',
     conta:CC, valor:240.96 },
   { id:16, data:'2026-11-26', dataPagamento:'2026-11-25', status:'pago', tipo:'gasto',
     conta:CC, valor:179.02 },
   { id:17, data:'2026-11-28', dataPagamento:'2026-11-30', status:'pago', tipo:'gasto',
     conta:CC, valor:197.74 },
   { id:18, data:'2026-11-30', dataPagamento:'2026-11-30', status:'pago', tipo:'gasto',
     conta:CC, valor:2891.33 },
   { id:19, data:'2026-11-30', dataPagamento:'2026-11-30', status:'pago', tipo:'gasto',
     conta:CC, valor:787.78 },
   { id:20, data:'2026-11-30', dataPagamento:'2026-11-30', status:'pago', tipo:'gasto',
     conta:CC, valor:734.36 },
   { id:21, data:'2026-11-30', dataPagamento:'2026-11-30', status:'pago', tipo:'gasto',
     conta:CC, valor:575.31 },
   { id:22, data:'2026-11-30', dataPagamento:'2026-11-30', status:'pago', tipo:'gasto',
     conta:CC, valor:723.74 },
   { id:23, data:'2026-11-10', dataPagamento:'2026-11-10', status:'pago', tipo:'transferencia',
     conta:CC, contraparte:'Cartão BB Empresarial Visa', valor:16 },
   { id:24, data:'2026-11-30', dataPagamento:'2026-11-30', status:'pago', tipo:'gasto',
     conta:CC, valor:2.35 }],
  [CC, '336 · C6 Bank · Conta Corrente', '085 · Únilos · 50762-8'],
  nov, -66002.48);

if(falhas){
  console.error('\n' + falhas + ' caso(s) em que o saldo da conta não bate com o extrato.');
  console.error('Saldo errado não dá erro em lugar nenhum: ele só aparece como um número');
  console.error('com cara de certo. Conserte antes de subir.');
  process.exit(1);
}
console.log('OK · saldo de conta bate com o extrato em 14 casos');
