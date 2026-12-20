# UART bring-up — fw-board-a

Jump: [pictures](#pictures), [refused pictures](#refused-pictures), [코드](#코드-색), [second run](#run-1), [no such place](#nowhere).

## Pictures

PNG: ![sine wave on the scope](md-plus/wave.png)

JPEG: ![test card](./md-plus/photo.jpg)

GIF: ![moving pattern](md-plus/anim.gif)

WebP: ![colour bars](md-plus/bars.webp)

SVG: ![UART to MCU](md-plus/block.svg)

한글 이름: ![파형](<md-plus/파형 캡처.png>) and percent-encoded ![파형](md-plus/%ED%8C%8C%ED%98%95%20%EC%BA%A1%EC%B2%98.png)

| run | scope |
|---|---|
| 1 | ![in a table](md-plus/block.svg) |

## Refused pictures

- remote: ![remote](https://example.invalid/a.png)
- absolute: ![absolute](/etc/a.png)
- above: ![above](../doc/md-plus/wave.png)
- data: ![data](data:image/png;base64,AAAA)
- missing: ![missing](md-plus/none.png)
- no picture: ![text file](md-plus.md)
- without a description: ![](md-plus/none.png)

## 코드 색

```c
#include <stdint.h>
/* ring buffer */
static uint8_t rx[64]; // bytes
#define BAUD 115200u
int put(char c) { return c == '\n' ? -1 : (int)(0x1F & c); }
```

```cpp
template <typename T> constexpr auto mask = T{1'000};
auto path = R"(C:\fw\board "a")"; // raw
```

```python
@retry(times=3)
def read(port: str = "/dev/ttyUSB0") -> bytes:
    """One frame."""
    return None if not port else b"\x55" * 2  # sync
```

```sh
# flash, then watch
if [ -e "$PORT" ]; then loom run 3 'make flash' --timeout 60; fi
export PORT=${PORT:-/dev/ttyUSB0}
```

```json
{"board": "a", "baud": 115200, "ok": true, "error": null, "offsets": [0, -1.5e3]}
```

```ts
const frame = /^\[(\d+)\]/; // index
export async function next(id: number): Promise<string> { return `#${id}`; }
```

```rust
#[derive(Debug)]
fn crc<'a>(data: &'a [u8]) -> u16 { data.iter().fold(0xFFFF, |c, _| c) } // todo
```

```yaml
# CI
jobs:
  - name: "build"
    timeout: 30
    cache: true
```

```toml
[uart.1]
baud = 115200
name = "console" # default
```

```diff
--- a/uart.c
+++ b/uart.c
@@ -10,3 +10,3 @@
 int init(void)
-  baud = 9600;
+  baud = 115200;
```

```make
CC := arm-none-eabi-gcc
all: $(OBJS) board.ld # link
	$(CC) -o $@ "$<"
```

```dts
#include <dt-bindings/gpio/gpio.h>
&uart1 {
	#address-cells = <1>;
	status = "okay"; /* console */
	reg = <0x40011000 0x400>;
};
```

```text
no colour: if (x) return "y"; // 1
```

## Diagrams

```mermaid
flowchart LR
  A[UART 수신] -->|frame| B{CRC ok?}
  B -- yes --> C[(ring buffer)]
  B -- no --> D[drop]
```

```mermaid
sequenceDiagram
  participant H as Host
  participant B as Board
  H->>B: flash fw.bin
  Note right of B: erase and write
  B-->>H: OK
```

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Busy: rx
  Busy --> [*]
```

```mermaid
classDiagram
  class Uart {
    +int baud
    +read() bytes
  }
  Uart <|-- UartDma
```

```mermaid
gantt
  title Bring-up
  dateFormat YYYY-MM-DD
  section fw
  build :a1, 2026-01-05, 3d
  test :after a1, 2d
```

## Diagrams that stay code

```mermaid
flowchart LR
  A --> --> B
```

```mermaid
mindmap
  root((not in this build))
```

```mermaid
%%{init: {"theme": "forest"}}%%
flowchart LR
  A --> B
```

```mermaid
---
config:
  theme: forest
---
flowchart LR
  A --> B
```

## Run

### Result

The first run failed on `test_uart_rx`.

## Run

### Result

The second run passed. Back to the [top](#uart-bring-up-fw-board-a) or to the [pictures](#pictures).
