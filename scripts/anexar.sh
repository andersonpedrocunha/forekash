#!/usr/bin/env bash
# Anexa documento em lançamento do Extrato, pela rota do Worker.
#
#   ./scripts/anexar.sh <localId> <anexo|comprovante> <arquivo> [ ... ]
#
# Exemplo (dois documentos no mesmo lançamento):
#   ./scripts/anexar.sh 984 anexo ~/Downloads/NFSe.pdf 984 comprovante ~/Downloads/boleto.pdf
#
# O segredo vem do ambiente e NUNCA aparece na tela nem no histórico do shell:
#   FK_INGEST_TOKEN=... ./scripts/anexar.sh ...
# ou, se já estiver exportado na sessão, só rodar.
set -u
set -o pipefail

BASE="${FK_BASE:-https://forekash.com.br}"

if [ -z "${FK_INGEST_TOKEN:-}" ]; then
  echo "falta FK_INGEST_TOKEN no ambiente." >&2
  echo "   export FK_INGEST_TOKEN=\$(...)   # o mesmo valor que está no wrangler secret" >&2
  exit 2
fi

if [ "$#" -eq 0 ] || [ $(( $# % 3 )) -ne 0 ]; then
  echo "uso: $0 <localId> <anexo|comprovante> <arquivo> [ ... ]" >&2
  exit 1
fi

tipo_de() {
  case "$(printf '%s' "${1##*.}" | tr 'A-Z' 'a-z')" in
    pdf)        echo application/pdf ;;
    png)        echo image/png ;;
    jpg|jpeg)   echo image/jpeg ;;
    gif)        echo image/gif ;;
    webp)       echo image/webp ;;
    xml)        echo application/xml ;;
    txt|csv)    echo text/plain ;;
    *)          echo '' ;;
  esac
}

falhas=0
while [ "$#" -gt 0 ]; do
  id="$1"; campo="$2"; arq="$3"; shift 3

  if [ ! -f "$arq" ]; then
    echo "✗ $id · arquivo não existe: $arq" >&2
    falhas=$((falhas+1)); continue
  fi

  nome="$(basename "$arq")"
  tipo="$(tipo_de "$nome")"
  if [ -z "$tipo" ]; then
    echo "✗ $id · extensão não aceita: $nome" >&2
    falhas=$((falhas+1)); continue
  fi

  # Nome vai percent-encoded no header: cabeçalho HTTP não carrega acento nem espaço.
  nome_enc="$(printf '%s' "$nome" | python3 -c 'import sys,urllib.parse; sys.stdout.write(urllib.parse.quote(sys.stdin.read(), safe=""))')"

  resp="$(curl -sS -w '\n%{http_code}' -X POST "$BASE/api/extrato/anexo" \
    -H "authorization: Bearer $FK_INGEST_TOKEN" \
    -H "content-type: $tipo" \
    -H "x-fk-local-id: $id" \
    -H "x-fk-campo: $campo" \
    -H "x-fk-nome: $nome_enc" \
    --data-binary "@$arq")"

  codigo="$(printf '%s' "$resp" | tail -1)"
  corpo="$(printf '%s' "$resp" | sed '$d')"

  if [ "$codigo" = "200" ]; then
    echo "✓ $id · $campo · $nome"
  else
    echo "✗ $id · $campo · $nome → HTTP $codigo" >&2
    echo "    $corpo" >&2
    falhas=$((falhas+1))
  fi
done

[ "$falhas" -eq 0 ] || { echo "" >&2; echo "$falhas falha(s)." >&2; exit 1; }
echo ""
echo "pronto. abra o lançamento no Extrato pra ver o documento na seção Documento."
