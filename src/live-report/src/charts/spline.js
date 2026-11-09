/**
 * StarBot 直播报告生成器（Node.js 移植版）
 *
 * 本文件是 StarBot（https://github.com/Starlwr/StarBot，采用 AGPL-3.0 许可）
 * Python 版直播报告绘制部分的 Node.js 移植，为其衍生作品。
 * Copyright (C) 2022-2026 Starlwr 及 StarBot 贡献者（原始 Python 实现）。
 *
 * 本程序为自由软件：你可以在自由软件基金会发布的 GNU Affero 通用公共许可证
 * 第 3 版（且仅限第 3 版）的条款下重新发布和/或修改它。本程序按“现状”提供，
 * 不附带任何担保。完整许可证文本见仓库根目录的 LICENSE 文件。
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * 三次样条插值
 * 对齐 Python 版使用的 scipy.interpolate.make_interp_spline（k=3，默认 not-a-knot 边界条件）
 * 点数不足以进行 not-a-knot 插值（< 4）时退化为自然边界三次样条（3 点）或线性插值（2 点）
 */

/**
 * 构建样条函数
 *
 * @param {Array<number>} xs x 轴数据（严格递增）
 * @param {Array<number>} ys y 轴数据
 * @returns {(x: number) => number} 样条求值函数，定义域外自动截断到边界
 */
export function createSpline(xs, ys) {
    const n = xs.length;
    if (n !== ys.length) {
        throw new Error("样条插值错误, x 轴与 y 轴数据长度不一致");
    }
    if (n === 0) {
        return () => 0;
    }
    if (n === 1) {
        return () => ys[0];
    }
    if (n === 2) {
        return (x) => interpolateLinear(xs, ys, x);
    }

    let M;
    if (n === 3) {
        M = solveSecondDerivatives(xs, ys, "natural");
    } else if (n <= 600) {
        M = solveSecondDerivatives(xs, ys, "not-a-knot");
    } else {
        // 数据点极多时为避免稠密求解的超线性开销，退化为 Catmull-Rom 切线插值
        return createCatmullRomSpline(xs, ys);
    }
    return (x) => {
        if (x <= xs[0]) {
            return evalSegment(xs, ys, M, 0, xs[0]);
        }
        if (x >= xs[n - 1]) {
            return evalSegment(xs, ys, M, n - 2, xs[n - 1]);
        }
        // 二分查找所属区间
        let lo = 0, hi = n - 1;
        while (hi - lo > 1) {
            const mid = (lo + hi) >> 1;
            if (xs[mid] <= x) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        return evalSegment(xs, ys, M, lo, x);
    };
}

function interpolateLinear(xs, ys, x) {
    if (x <= xs[0]) {
        return ys[0];
    }
    if (x >= xs[xs.length - 1]) {
        return ys[ys.length - 1];
    }
    const t = (x - xs[0]) / (xs[1] - xs[0]);
    return ys[0] + t * (ys[1] - ys[0]);
}

/**
 * 构建并求解各节点二阶导数 M 的线性方程组
 * not-a-knot：首段与次段三次多项式相同、末段与倒数第二段相同（与 scipy 默认行为一致）
 * natural：两端二阶导数为 0
 */
function solveSecondDerivatives(xs, ys, boundary) {
    const n = xs.length;
    const h = new Float64Array(n - 1);
    for (let i = 0; i < n - 1; i++) {
        h[i] = xs[i + 1] - xs[i];
    }

    const A = Array.from({ length: n }, () => new Float64Array(n));
    const b = new Float64Array(n);

    // 内部节点方程：三对角
    for (let i = 1; i < n - 1; i++) {
        A[i][i - 1] = h[i - 1];
        A[i][i] = 2 * (h[i - 1] + h[i]);
        A[i][i + 1] = h[i];
        b[i] = 6 * ((ys[i + 1] - ys[i]) / h[i] - (ys[i] - ys[i - 1]) / h[i - 1]);
    }

    if (boundary === "not-a-knot") {
        // 首段与次段三阶导数相等: h1*M0 - (h0+h1)*M1 + h0*M2 = 0
        A[0][0] = h[1];
        A[0][1] = -(h[0] + h[1]);
        A[0][2] = h[0];
        b[0] = 0;
        // 末段与倒数第二段三阶导数相等
        A[n - 1][n - 3] = h[n - 2];
        A[n - 1][n - 2] = -(h[n - 3] + h[n - 2]);
        A[n - 1][n - 1] = h[n - 3];
        b[n - 1] = 0;
    } else {
        A[0][0] = 1;
        b[0] = 0;
        A[n - 1][n - 1] = 1;
        b[n - 1] = 0;
    }

    return solveDense(A, b);
}

/**
 * 三次样条段求值：
 * S(x) = M_i*(x_{i+1}-x)^3/(6h) + M_{i+1}*(x-x_i)^3/(6h)
 *      + (y_i - M_i*h^2/6)*(x_{i+1}-x)/h + (y_{i+1} - M_{i+1}*h^2/6)*(x-x_i)/h
 */
function evalSegment(xs, ys, M, i, x) {
    const h = xs[i + 1] - xs[i];
    const a = xs[i + 1] - x;
    const c = x - xs[i];
    return M[i] * a * a * a / (6 * h) + M[i + 1] * c * c * c / (6 * h)
        + (ys[i] - M[i] * h * h / 6) * a / h + (ys[i + 1] - M[i + 1] * h * h / 6) * c / h;
}

/**
 * Catmull-Rom 切线的三次 Hermite 插值（大规模数据的退化方案）
 */
function createCatmullRomSpline(xs, ys) {
    const n = xs.length;
    const m = new Float64Array(n);
    for (let i = 1; i < n - 1; i++) {
        m[i] = (ys[i + 1] - ys[i - 1]) / (xs[i + 1] - xs[i - 1]);
    }
    m[0] = (ys[1] - ys[0]) / (xs[1] - xs[0]);
    m[n - 1] = (ys[n - 1] - ys[n - 2]) / (xs[n - 1] - xs[n - 2]);
    return (x) => {
        if (x <= xs[0]) return ys[0];
        if (x >= xs[n - 1]) return ys[n - 1];
        let lo = 0, hi = n - 1;
        while (hi - lo > 1) {
            const mid = (lo + hi) >> 1;
            if (xs[mid] <= x) lo = mid; else hi = mid;
        }
        const h = xs[lo + 1] - xs[lo];
        const t = (x - xs[lo]) / h;
        const t2 = t * t, t3 = t2 * t;
        const h00 = 2 * t3 - 3 * t2 + 1;
        const h10 = t3 - 2 * t2 + t;
        const h01 = -2 * t3 + 3 * t2;
        const h11 = t3 - t2;
        return h00 * ys[lo] + h10 * h * m[lo] + h01 * ys[lo + 1] + h11 * h * m[lo + 1];
    };
}

/**
 * 列主元高斯消元求解稠密线性方程组
 */
function solveDense(A, b) {
    const n = b.length;
    for (let col = 0; col < n; col++) {
        let piv = col;
        for (let r = col + 1; r < n; r++) {
            if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) {
                piv = r;
            }
        }
        if (piv !== col) {
            [A[col], A[piv]] = [A[piv], A[col]];
            [b[col], b[piv]] = [b[piv], b[col]];
        }
        const p = A[col][col];
        if (Math.abs(p) < 1e-12) {
            continue;
        }
        for (let r = col + 1; r < n; r++) {
            const f = A[r][col] / p;
            if (f === 0) {
                continue;
            }
            for (let c = col; c < n; c++) {
                A[r][c] -= f * A[col][c];
            }
            b[r] -= f * b[col];
        }
    }

    const x = new Float64Array(n);
    for (let r = n - 1; r >= 0; r--) {
        let s = b[r];
        for (let c = r + 1; c < n; c++) {
            s -= A[r][c] * x[c];
        }
        x[r] = Math.abs(A[r][r]) < 1e-12 ? 0 : s / A[r][r];
    }
    return x;
}
