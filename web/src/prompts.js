// Prompts the user pastes into an external AI together with the exported PNGs.
// Reading rules come from the real manuals (docs §06). Kitlog never calls an AI itself.
import { exportFileName, exportSize } from './exporter.js';

// pages: [{ doc, page, kind }] where doc = document object (with seq), page = page object
function fileTable(kit, pages, format) {
  return pages
    .map(({ doc, page }) => {
      const { width, height } = exportSize(page, doc.kind);
      return `- ${exportFileName(kit.name, doc.seq, page.page_no, format)} → "doc": ${doc.seq}, "page": ${page.page_no}, ${width}x${height}px`;
    })
    .join('\n');
}

export function decalPrompt(kit, pages, format) {
  const first = pages[0];
  const size = exportSize(first.page, first.doc.kind);
  return `첨부한 이미지는 프라모델 설명서의 데칼(마킹) 위치 페이지입니다.
각 이미지에서 데칼 번호(지시선 끝에 있는 동그라미·마름모 같은 테두리 안의 숫자)를 빠짐없이 찾아, 아래 형식의 JSON만 답해 주세요. 설명 문장은 쓰지 마세요.

[이미지 파일 → doc / page]
${fileTable(kit, pages, format)}

[규칙]
1. 번호 표시 하나 = decals 항목 하나. 같은 번호가 여러 곳에 있으면 각각 따로 기록하고, id는 모두 다르게 붙입니다.
2. x, y는 번호 표시(동그라미·마름모)의 "중심"을 이미지 폭·높이에 대한 0~1 비율로 적습니다(소수 4자리, 왼쪽 위가 0,0). 지시선이 가리키는 끝점이 아닙니다. 테두리 없이 글자로만 적힌 번호(아래 4번)는 그 글자의 중심을 씁니다. 세로 위치가 번호 표시보다 아래로 밀리지 않게 주의합니다.
3. 번호 옆에 "両側", "对侧相同", "same on opposite", "Both sides"가 있거나, "另一边:35"처럼 반대쪽에도 같은 번호를 쓰라고 되어 있으면 같은 번호를 두 장 붙이는 것이므로 "count": 2 (항목은 하나).
4. "反対側は ⑱", "对侧 ⑱", "For the other side ⑱", "另一边:18", "侧面:18"처럼 다른 번호가 따로 적혀 있으면, 그 번호도 별도 항목으로 기록하고 "oppositeOf"에 짝이 되는 번호를 적습니다(예: ⑰ 옆에 "另一边:18"이면 18 항목에 "oppositeOf": "17").
5. 페이지 위에 A~F 같은 구역 표시가 있고 구역마다 번호가 1부터 다시 시작하면 "section": "B"처럼 구역을 적습니다.
6. 읽기 애매한 번호는 추측하지 말고, 읽은 값에 "confidence"(0~1)를 낮게 적습니다.
7. doc, page는 위 표의 값을 그대로 씁니다.

[출력 형식]
{
  "schemaVersion": "1.1",
  "kind": "decal",
  "kitId": "kit-${kit.id}",
  "pages": [
    {
      "doc": ${first.doc.seq},
      "page": ${first.page.page_no},
      "imageWidth": ${size.width},
      "imageHeight": ${size.height},
      "decals": [
        { "id": "d${first.doc.seq}p${first.page.page_no}-001", "number": "12", "x": 0.4912, "y": 0.2690 },
        { "id": "d${first.doc.seq}p${first.page.page_no}-002", "number": "5", "x": 0.6705, "y": 0.1545, "count": 2 },
        { "id": "d${first.doc.seq}p${first.page.page_no}-003", "number": "18", "x": 0.1623, "y": 0.5975, "oppositeOf": "17" }
      ]
    }
  ]
}`;
}

export function partsPrompt(kit, pages, format) {
  const first = pages[0];
  return `첨부한 이미지는 프라모델 조립 설명서 페이지입니다.
각 조립 단계(01-1, 03-12 같은 단계 번호)마다 그 단계에서 쓰는 부품 표기를 빠짐없이 찾아, 아래 형식의 JSON만 답해 주세요. 설명 문장은 쓰지 마세요.

[이미지 파일 → doc / page]
${fileTable(kit, pages, format)}

[규칙]
1. 부품 표기는 런너 이름 + 부품 번호입니다(예: A13, H4). 동그라미 안 숫자가 부품 번호입니다. 런너 이름이 단어여도 인쇄된 그대로 전부 적습니다. 마지막 글자만 남기지 마세요: BaseD⑯→"BaseD-16"("D16" 아님), PCB⑤→"PCB-5". 런너 이름은 번호 바로 옆에 붙어 인쇄된 것만입니다. 쪽 제목이나 부위 이름(BODY, SHIELD 등)은 런너 이름이 아닙니다.
2. 런너 이름에 숫자가 있거나(D1, D2, N1 …) 두 글자 이상이면 런너와 부품 번호를 "-"로 구분합니다: D1①→"D1-1", D2⑩→"D2-10". 한 글자 런너는 구분자 없이 "A13".
3. 6과 9: 밑줄이 그어진 쪽이 6입니다(반다이 표기).
4. 한 단계에서 같은 부품을 두 번 쓰면 두 번 적습니다. "(D2⑨)"처럼 괄호 안 대체 부품도 따로 적습니다.
5. 단계 제목 옆에 "×2" 같은 배수 표시가 있으면 "repeat": 2.
6. 섹션 박스에 "使用するパーツ / Parts to be used" 같은 사용 런너 목록이 있으면 sections에 적습니다(없으면 생략).
7. 런너 전체 그림만 있는 부품 목록 페이지는 무시합니다. 데칼·스티커 번호는 부품이 아닙니다.
8. 각 단계에 그 단계 번호 표시("01-3" 같은 글자 상자)의 중심 위치를 "x", "y"로 적습니다. 이미지 폭·높이에 대한 0~1 비율, 소수 4자리, 왼쪽 위가 0,0입니다.
9. doc, page는 위 표의 값을 그대로 씁니다.

[출력 형식]
{
  "schemaVersion": "1.1",
  "kind": "parts",
  "kitId": "kit-${kit.id}",
  "pages": [
    {
      "doc": ${first.doc.seq},
      "page": ${first.page.page_no},
      "sections": [ { "section": "01", "title": "HEAD UNIT", "runners": ["A", "B", "C", "D1", "E", "H"] } ],
      "steps": [
        { "step": "01-1", "repeat": 1, "x": 0.0812, "y": 0.1530, "parts": ["H4", "E3", "H3"] },
        { "step": "01-3", "repeat": 1, "x": 0.5405, "y": 0.1530, "parts": ["B2", "D1-1", "A18"] }
      ]
    }
  ]
}`;
}
