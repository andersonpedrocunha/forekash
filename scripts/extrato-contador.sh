#!/usr/bin/env bash
# Guarda extrato bancário na aba Contador, pela rota do Worker.
#
#   ./scripts/extrato-contador.sh <AAAA-MM> <contaId> <"rótulo da conta"> <arquivo> [ ... ]
#
# Exemplo:
#   ./scripts/extrato-contador.sh 2026-11 5 "001 · Banco do Brasil · 122499-9" ~/Downloads/extrato.ofx
#
# O arquivo vai pro bucket em {org}/extrato/{AAAA-MM}/ e o registro entra no
# blob `contador`, em extratos[AAAA-MM] — que é de onde a aba monta a lista.
# Reenviar o MESMO nome no mesmo mês substitui o registro, não duplica.
#
# O segredo sai do Keychain (item "forekash-ingest") ou de FK_INGEST_TOKEN.
set -u
set -o pipefail

BASE="${FK_BASE:-https://forekash.com.br}"

if [ -z "${FK_INGEST_TOKEN:-}" ]; then
  FK_INGEST_TOKEN="$(security find-generic-password -s forekash-ingest -w 2>/dev/null || true)"
fi
if [ -z "${FK_INGEST_TOKEN:-}" ]; then
  echo "não achei o segredo. guarde no Keychain:" >&2
  echo "  security add-generic-password -U -s forekash-ingest -a \"\$USER\" -w" >&2
  exit 2
fi

if [ "$#" -eq 0 ] || [ $(( $# % 4 )) -ne 0 ]; then
  echo "uso: $0 <AAAA-MM> <contaId> <\"rótulo\"> <arquivo> [ ... ]" >&2
  exit 1
fi

# OFX não tem tipo próprio no bucket: vai como texto, que é o que ele é.
tipo_de() {
  case "$(printf '%s' "${1##*.}" | tr 'A-Z' 'a-z')" in
    pdf)      echo application/pdf ;;
    ofx|txt)  echo text/plain ;;
    xml)      echo application/xml ;;
    csv)      echo text/csv ;;
    png)      echo image/png ;;
    jpg|jpeg) echo image/jpeg ;;
    *)        echo '' ;;
  esac
}

enc() { printf '%s' "$1" | python3 -c 'import sys,urllib.parse; sys.stdout.write(urllib.parse.quote(sys.stdin.read(), safe=""))'; }

falhas=0
while [ "$#" -gt 0 ]; do
  ym="$1"; conta_id="$2"; rotulo="$3"; arq="$4"; shift 4

  if [ ! -f "$arq" ]; then
    echo "✗ $ym · arquivo não existe: $arq" >&2
    falhas=$((falhas+1)); continue
  fi

  nome="$(basename "$arq")"
  tipo="$(tipo_de "$nome")"
  if [ -z "$tipo" ]; then
    echo "✗ $ym · extensão não aceita: $nome" >&2
    falhas=$((falhas+1)); continue
  fi

  resp="$(curl -sS -w '\n%{http_code}' -X POST "$BASE/api/contador/extrato" \
    -H "authorization: Bearer $FK_INGEST_TOKEN" \
    -H "content-type: $tipo" \
    -H "x-fk-ym: $ym" \
    -H "x-fk-conta-id: $conta_id" \
    -H "x-fk-banco: $(enc "$rotulo")" \
    -H "x-fk-nome: $(enc "$nome")" \
    --data-binary "@$arq")"

  codigo="$(printf '%s' "$resp" | tail -1)"
  corpo="$(printf '%s' "$resp" | sed '$d')"

  if [ "$codigo" = "200" ]; then
    case "$corpo" in *'"substituiu":true'*) marca="↻";; *) marca="✓";; esac
    echo "$marca $ym · $rotulo · $nome"
  else
    echo "✗ $ym · $nome → HTTP $codigo" >&2
    echo "    $corpo" >&2
    falhas=$((falhas+1))
  fi
done

[ "$falhas" -eq 0 ] || { echo "" >&2; echo "$falhas falha(s)." >&2; exit 1; }
echo ""
echo "pronto. abra a aba Contador no mês correspondente."
