"""
서원농산 실시간 낙찰 수집 — 실행 파일
서울청과와 동화청과를 동시에(각자 스레드로) 감시하다가, 새 낙찰이 보이면
바로 seowon-nongsan 서버로 올립니다.

사용법:
  1) pip install -r requirements.txt
  2) playwright install chromium   (동화청과용 브라우저, 한 번만)
  3) secrets.example.json 을 secrets.json 으로 복사하고 ID/비밀번호를 직접 입력
  4) python main.py   (콘솔 창을 계속 열어 두세요)
"""
import json
import os
import sys
import threading

import seoul_poller
import donghwa_poller
from seowon_bridge import Bridge

HERE = os.path.dirname(os.path.abspath(__file__))


def load_config():
    path = os.path.join(HERE, "secrets.json")
    if not os.path.exists(path):
        print("secrets.json 이 없습니다.")
        print("secrets.example.json 을 복사해서 secrets.json 을 만들고,")
        print("그 안에 서울청과/동화청과 ID·비밀번호를 직접 입력한 뒤 다시 실행하세요.")
        sys.exit(1)
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def disable_quickedit():
    """콘솔 창의 '선택'(빠른 편집) 모드를 끈다.
    이 모드가 켜진 창을 마우스로 누르면 창이 '선택' 상태로 멈추고, 그동안 화면에 글을 쓰려는
    스레드(예: 서울청과)가 통째로 멈춘다(2026-12-21 서울청과가 15시부터 7시간 넘게 멈춘 원인).
    윈도우가 아니거나 콘솔이 없으면 아무것도 하지 않는다."""
    if os.name != "nt":
        return
    try:
        import ctypes
        k32 = ctypes.windll.kernel32
        h = k32.GetStdHandle(-10)          # STD_INPUT_HANDLE
        mode = ctypes.c_uint32()
        if not k32.GetConsoleMode(h, ctypes.byref(mode)):
            return
        ENABLE_QUICK_EDIT_MODE = 0x0040
        ENABLE_EXTENDED_FLAGS = 0x0080
        k32.SetConsoleMode(h, (mode.value & ~ENABLE_QUICK_EDIT_MODE) | ENABLE_EXTENDED_FLAGS)
    except Exception:
        pass


def main():
    disable_quickedit()
    cfg = load_config()
    print(f"서버: {cfg['server_url']}  /  보내는 이름: {cfg['user']}")
    print("서울청과·동화청과 감시를 시작합니다. 끄려면 이 창에서 Ctrl+C.")

    # 두 시장이 같은 Bridge 하나를 나눠 쓴다 — 보내기는 그 안에서 별도 스레드가 하므로
    # 서버가 느리거나 잠깐 끊겨도 사이트를 읽는 반복문은 멈추지 않는다.
    bridge = Bridge(cfg["server_url"], user=cfg.get("user", "수집기"))

    threads = [
        threading.Thread(target=seoul_poller.run, args=(cfg, bridge), daemon=True, name="서울청과"),
        threading.Thread(target=donghwa_poller.run, args=(cfg, bridge), daemon=True, name="동화청과"),
    ]
    for t in threads:
        t.start()
    try:
        for t in threads:
            t.join()
    except KeyboardInterrupt:
        print("종료합니다.")


if __name__ == "__main__":
    main()
