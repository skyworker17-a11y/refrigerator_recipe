"""OpenRouter 호출 예시. 키는 코드에 적지 않고 .env 에서만 읽습니다.

설치: pip install openai python-dotenv
"""
import os

from dotenv import load_dotenv
from openai import OpenAI

load_dotenv()  # .env -> 환경 변수

api_key = os.getenv("OPENROUTER_API_KEY")
if not api_key:
    raise SystemExit("OPENROUTER_API_KEY 가 .env 에 설정되어 있지 않습니다.")

client = OpenAI(
    api_key=api_key,
    base_url=os.getenv("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1"),
)

resp = client.chat.completions.create(
    model="nvidia/nemotron-3-ultra-550b-a55b:free",  # 무료 모델 (유료 모델로 바꾸면 과금됨)
    messages=[{"role": "user", "content": "안녕!"}],
)
print(resp.choices[0].message.content)  # 키는 절대 print/log 하지 않기
