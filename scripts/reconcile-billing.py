"""离线对照 CASA 导出账单与合成测试报告；不联网，不修改生产账本。"""
import argparse
import csv
import json
from datetime import datetime
from decimal import Decimal
from pathlib import Path


def moment(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def reconcile(csv_path, report_paths):
    with csv_path.open(encoding="utf-8-sig", newline="") as file:
        bills = list(csv.DictReader(file))
    matched, missing, used = [], [], set()
    for path in report_paths:
        report = json.loads(path.read_text())
        model = report["模型"]
        if not model.startswith("gemini-"):
            raise ValueError("只接受 Gemini 合成测试报告")
        for item in report["明细"]:
            if item.get("错误"):
                missing.append({"报告": path.name, "模型": model, "轮次": item["轮次"], "原因": "原请求失败，不能按成功用量匹配"})
                continue
            stream = item.get("流式", False)
            raw = item.get("原始用量", {}).get("prompt_tokens", item.get("原始输入"))
            output = item.get("原始用量", {}).get("completion_tokens", item.get("输出"))
            finish = moment(item["完成时间"])
            candidates = []
            for index, bill in enumerate(bills):
                if index in used or bill["Model"] != model or bill["Type"] != ("Stream" if stream else "Sync") or bill["Inbound Endpoint"] != "/v1/chat/completions":
                    continue
                if abs((moment(bill["Time"]) - finish).total_seconds()) > 3 or int(bill["Output Tokens"]) != output:
                    continue
                uncached, cached = int(bill["Input Tokens"]), int(bill["Cache Read Tokens"])
                # CASA 同步可能返回净输入，流式通常返回包含缓存的总输入。
                if raw in (uncached, uncached + cached):
                    candidates.append((index, bill))
            if len(candidates) != 1:
                missing.append({"报告": path.name, "模型": model, "轮次": item["轮次"], "原因": f"账单匹配数量为 {len(candidates)}，不猜测关联"})
                continue
            index, bill = candidates[0]
            used.add(index)
            uncached, cached = int(bill["Input Tokens"]), int(bill["Cache Read Tokens"])
            total = uncached + cached
            row = {"路径": "独立直连" if "原始用量" in item else "本机MagPie", "模型": model, "轮次": item["轮次"], "流式": stream, "上游账单时间": bill["Time"], "原始API输入": raw, "上游未缓存输入": uncached, "上游缓存读取": cached, "上游总输入": total, "输出": output, "上游实际扣费美元": bill["Billed Cost"], "上游标准扣费美元": bill["Original Cost"]}
            if "缓存读取" in item:
                row.update({"插件缓存估算": item["缓存读取"], "缓存误差tokens": item["缓存读取"] - cached, "总输入误差百分比": round((item["校准总输入"] - total) / max(total, 1) * 100, 6), "前缀比例": item["前缀比例"], "宿主厂商": item["厂商"]})
            matched.append(row)
    return {"核对说明": "浏览器导出的 CASA 官方 CSV 与合成测试按模型、类型、端点、完成时间±3秒、输入和输出共同唯一匹配。只保留测试计量，不输出账户标识、IP、密钥或其他会话。", "明细": matched, "未匹配": missing, "实际合计美元": str(sum((Decimal(row["上游实际扣费美元"]) for row in matched), Decimal(0)))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("账单CSV", type=Path)
    parser.add_argument("测试报告", type=Path, nargs="+")
    parser.add_argument("--output", type=Path, required=True, help="脱敏对账结果路径")
    args = parser.parse_args()
    result = reconcile(args.账单CSV, args.测试报告)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.touch(mode=0o600, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"成功匹配": len(result["明细"]), "未匹配": result["未匹配"], "实际合计美元": result["实际合计美元"]}, ensure_ascii=False))
    if result["未匹配"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
