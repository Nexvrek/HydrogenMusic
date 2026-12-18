<script setup lang="ts">
// 数据校验动画组件（复刻原版 DataCheckAnimaton）：登录成功/失败时的科技风视觉特效，黑底闪烁 → 符号扫描 → 边框闪烁 → 幕布滑走

import { ref } from 'vue'

const error = ref(false)

function errorAnimation() {
  error.value = true
}

defineExpose({ errorAnimation })
</script>

<template>
  <div class="check-animation" :class="{ 'check-error-animation': error }">
    <div class="white-border">
      <div class="check-text">
        <!-- 四象限同时短闪的 "/" -->
        <div class="text">/</div>
        <div class="text">/</div>
        <div class="text">/</div>
        <div class="text">/</div>
        <!-- 四象限依次扫描：* 闪现消失 → / 闪现固定 -->
        <div class="text1">*</div>
        <div class="text2">/</div>
        <div class="text3">*</div>
        <div class="text4">/</div>
        <div class="text5">*</div>
        <div class="text6">/</div>
        <div class="text7">*</div>
        <div class="text8">/</div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
// 最外层：黑色背景闪烁入场
.check-animation {
  position: relative;
  opacity: 0;
  overflow: hidden;

  // 黑色背景（::after 伪元素），后续滑走
  &::after {
    content: '';
    width: 100%;
    height: 100%;
    background-color: black;
    position: absolute;
    z-index: -1;
    top: 0;
    left: 0;
    // T+1.7s 黑色幕布从顶向下滑走
    animation: black-clear 0.6s 1.7s cubic-bezier(.24, 1, .48, .98) forwards;
  }

  // T+0.3s 整体闪烁入场（闪一次后固定显示）
  animation: black-back-twinkle 0.2s 0.3s linear forwards;

  // 白色粗边框
  .white-border {
    width: 99%;
    height: 99%;
    border: 6px solid rgb(0, 0, 0);
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    align-items: center;
    justify-items: center;
    // T+0.6s 白色边框入场 → 收缩到 94% → 黑白闪烁 → 固定黑色
    animation: white-border 1s 0.6s ease forwards;

    // 四象限符号区
    .check-text {
      width: 100%;
      height: 100%;
      position: relative;
      font: 46px SourceHanSansCN-Heavy;
      color: white;
      // T+1.7s 文字从白变黑（配合幕布滑走）
      animation: font-color 0.2s 1.7s forwards;

      // 所有符号 div 的基础样式
      div {
        width: 50%;
        height: 50%;
        display: flex;
        justify-content: center;
        align-items: center;
        position: absolute;
        opacity: 0;
      }

      // 四个 "/" 同时短闪（T+0.5s）
      .text {
        animation: text-twinkle 0.1s 0.5s linear forwards;
      }

      // 象限定位：左上
      .text:nth-child(1), .text1, .text2 {
        top: 0;
        left: 0;
      }
      // 象限定位：右上
      .text:nth-child(2), .text3, .text4 {
        top: 0;
        right: 0;
      }
      // 象限定位：左下
      .text:nth-child(3), .text5, .text6 {
        bottom: 0;
        left: 0;
      }
      // 象限定位：右下
      .text:nth-child(4), .text7, .text8 {
        bottom: 0;
        right: 0;
      }

      // 依次扫描：* 闪现消失（text1），/ 闪现固定（text2），间隔 0.1s
      .text1 { animation: text1 0.1s 0.6s linear forwards; }
      .text2 { animation: text2 0.1s 0.7s linear forwards; }
      .text3 { animation: text1 0.1s 0.8s linear forwards; }
      .text4 { animation: text2 0.1s 0.9s linear forwards; }
      .text5 { animation: text1 0.1s 1s linear forwards; }
      .text6 { animation: text2 0.1s 1.1s linear forwards; }
      .text7 { animation: text1 0.1s 1.2s linear forwards; }
      .text8 { animation: text2 0.1s 1.3s linear forwards; }
    }
  }
}

// error 模式：边框变红，背景变红
.check-error-animation {
  &::after {
    animation: error2 0.2s 1s linear forwards;
  }

  .white-border {
    animation: white-border-error 1s 0.6s ease forwards;

    .check-text {
      animation: none;
    }
  }
}

// Keyframes

// 黑色背景闪烁入场
@keyframes black-back-twinkle {
  0% { opacity: 1; }
  50% { opacity: 1; }
  60% { opacity: 0; }
  90% { opacity: 0; }
  100% { opacity: 1; }
}

// 黑色幕布从顶向下滑走
@keyframes black-clear {
  0% { top: 0; }
  100% { top: 100%; }
}

// 白色边框入场 → 收缩 → 黑白闪烁
@keyframes white-border {
  0% { border: 6px solid rgb(255, 255, 255); }
  40% { border: 6px solid rgb(255, 255, 255); width: 94%; height: 94%; }
  75% { border: 6px solid rgb(255, 255, 255); }
  80% { border: 6px solid rgb(0, 0, 0); }
  90% { border: 6px solid rgb(255, 255, 255); }
  95% { border: 6px solid rgb(0, 0, 0); }
  100% { border: 6px solid rgb(0, 0, 0); width: 94%; height: 94%; }
}

// 文字从白变黑
@keyframes font-color {
  100% { color: black; }
}

// "/" 同时短闪
@keyframes text-twinkle {
  0% { opacity: 1; }
  90% { opacity: 1; }
  100% { display: none; }
}

// 符号 * 闪现后消失
@keyframes text1 {
  0% { opacity: 1; }
  80% { opacity: 1; }
  100% { opacity: 0; }
}

// 符号 / 闪现后固定
@keyframes text2 {
  0% { opacity: 0; }
  80% { opacity: 0; }
  100% { opacity: 1; }
}

// error：背景变红闪烁
@keyframes error2 {
  0% { opacity: 1; background-color: red; }
  50% { opacity: 1; }
  60% { opacity: 0; }
  90% { opacity: 0; }
  100% { opacity: 1; background-color: red; }
}

// error：边框变红闪烁
@keyframes white-border-error {
  0% { border: 6px solid rgb(255, 255, 255); }
  40% { border: 6px solid rgb(255, 255, 255); width: 94%; height: 94%; }
  75% { border: 6px solid rgb(255, 255, 255); }
  80% { border: 6px solid rgb(255, 0, 0); }
  90% { border: 6px solid rgb(255, 255, 255); }
  95% { border: 6px solid rgb(255, 0, 0); }
  100% { border: 6px solid rgb(255, 255, 255); width: 94%; height: 94%; }
}
</style>
