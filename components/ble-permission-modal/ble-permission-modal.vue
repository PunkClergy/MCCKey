<template>
	<view v-if="visible" class="pm-mask">
		<view class="pm-card">
			<view class="pm-top">
				<view class="pm-top-main">
					<text class="pm-title">蓝牙权限体检</text>
					<text class="pm-desc">{{ summary }}</text>
				</view>
				<!-- 右上角关闭：放弃蓝牙，直接切回网络控车 -->
				<view class="pm-close" @click="handleClose">×</view>
			</view>

			<view class="pm-list">
				<view class="pm-item" v-for="item in items" :key="item.key">
					<view class="pm-icon" :class="'pm-icon--' + item.state">{{ MARK_TEXT[item.state] }}</view>
					<view class="pm-body">
						<view class="pm-row">
							<text class="pm-name">{{ item.name }}</text>
							<text class="pm-state" :class="'pm-state--' + item.state">{{ STATE_TEXT[item.state] }}</text>
						</view>
						<text class="pm-detail">{{ item.detail }}</text>
					</view>
				</view>
			</view>

			<view v-if="tipText" class="pm-tip">{{ tipText }}</view>

			<view v-if="primaryText" class="pm-primary" :class="{ 'pm-primary--busy': busy }"
				@click="handlePrimary">{{ primaryText }}</view>
			<!-- 三项没全过才给"重新检测"，和"知道了"不会同时出现 -->
			<view v-if="!allPassed" class="pm-retry"
				:class="{ 'pm-retry--primary': retryAsPrimary, 'pm-primary--busy': retryAsPrimary && busy }"
				@click="handleRetry">{{ retryText }}</view>
		</view>
	</view>
</template>

<script>
	import bleManager from '@/utils/BleKeyFun-utils-single.js';

	const STATE_TEXT = { pass: '正常', fail: '未拿到', unknown: '待确认', checking: '检测中' };
	const MARK_TEXT = { pass: '✓', fail: '!', unknown: '?', checking: '…' };
	// 弹窗先出来、再检测：结论没回来前先把该显示的几条占位挂上
	// iOS 没有"附近的设备"这项权限（Android 12 才有），不列入
	const PENDING_ITEMS = [
		{ key: 'bluetooth', name: '蓝牙开关', state: 'checking', detail: '正在检测…' },
		{ key: 'location', name: '定位权限', state: 'checking', detail: '正在检测…' },
		{ key: 'nearby', name: '附近设备权限', state: 'checking', detail: '正在检测…' }
	];
	const isIOSPlatform = () => {
		try {
			return /ios|iphone|ipad/i.test((uni.getSystemInfoSync() || {}).platform || '');
		} catch (err) {
			return false;
		}
	};
	const pendingItems = () => PENDING_ITEMS
		.filter((item) => !(item.key === 'nearby' && isIOSPlatform()))
		.map((item) => ({ ...item }));
	// 系统级设置统一说明，具体路径写在每一项里
	const SYSTEM_TIP = '这几项属于手机系统级设置，要到手机设置里打开，回来后点"重新检测"确认。';
	// 防暴力点击：弹窗里的按钮同样 3 秒内只放行一次
	const CLICK_GUARD_MS = 3000;

	export default {
		name: 'ble-permission-modal',
		data() {
			return {
				visible: false,
				items: [],
				report: null,
				busy: false,
				// 各按钮最近一次点击时间，用于 3 秒防暴力点击
				tapLog: {},
				hintLog: {},
				STATE_TEXT,
				MARK_TEXT
			};
		},
		computed: {
			summary() {
				const report = this.report;
				if (!report) {
					if (!this.visible) return '';
					const names = pendingItems().map((item) => item.name).join('、');
					return `正在检测${names}…`;
				}
				if (report.failed.length) {
					const names = report.failed.map((item) => item.name).join('、');
					return `${names}没有拿到，按下面提示处理`;
				}
				if (report.unknown.length) return `有 ${report.unknown.length} 项需要现场确认`;
				return '各项都已实测通过，可以正常控车';
			},
			// 三项全部实测通过才算过：有待确认也算没过
			allPassed() {
				const report = this.report;
				return !!report && !report.failed.length && !report.unknown.length;
			},
			canOpenSetting() {
				return !!(this.report && this.report.canOpenSet);
			},
			// 全过只剩"知道了"；没过只剩"重新检测"，能跳设置时才额外给修复入口
			primaryText() {
				if (!this.report) return '';
				if (this.allPassed) return '知道了';
				return this.canOpenSetting ? '去开启权限' : '';
			},
			// 没有主按钮时，"重新检测"顶上来当主按钮
			retryAsPrimary() {
				return !!this.report && !this.allPassed && !this.canOpenSetting;
			},
			retryText() {
				if (!this.report || this.busy) return '正在检测…';
				return '重新检测';
			},
			tipText() {
				const report = this.report;
				if (!report || this.allPassed) return '';
				if (report.failed.length) {
					return this.canOpenSetting
						? '点上面的按钮会直接跳到能开权限的页面，打开后回来点"重新检测"。'
						: SYSTEM_TIP;
				}
				return '有项没能确认，点"重新检测"实测一次。';
			}
		},
		mounted() {
			// 把弹窗交给本组件渲染，utils 便不再用 showModal 兜底
			bleManager.setReportViewer((report) => this.show(report));
		},
		beforeDestroy() {
			bleManager.setReportViewer(null);
		},
		methods: {
			show(report) {
				this.applyReport(report);
				this.busy = false;
				this.visible = true;
			},
			/** 立刻打开弹窗、三项都显示"检测中"，检测结果稍后再灌进来 */
			openPending() {
				this.report = null;
				this.items = pendingItems();
				this.busy = true;
				this.visible = true;
			},
			/** 结论到达：刷新三条明细；不动弹窗显隐 */
			applyReport(report) {
				this.report = report;
				this.items = report.items;
				this.busy = false;
			},
			close() {
				this.visible = false;
			},
			/** 点右上角 ×：全部通过就只是收尾，没全过则通知页面切回网络控车 */
			handleClose() {
				if (!this.guardTap('close')) return;
				this.visible = false;
				if (!this.allPassed) this.$emit('switch-network');
			},
			/** 防暴力点击：同一个按钮 3 秒内只放行一次，被拦下时给一句轻提示 */
			guardTap(key) {
				const now = Date.now();
				if (now - (this.tapLog[key] || 0) < CLICK_GUARD_MS) {
					if (now - (this.hintLog[key] || 0) > 1500) {
						this.hintLog[key] = now;
						uni.showToast({
							title: '操作太频繁，请稍后再试',
							icon: 'none',
							duration: 1500
						});
					}
					return false;
				}
				this.tapLog[key] = now;
				return true;
			},
			async handlePrimary() {
				if (this.busy) return;
				if (!this.guardTap('primary')) return;
				// 三项全过时主按钮就是"知道了"，点它关闭
				if (this.allPassed) return this.close();
				// 没过又不能跳设置：没有主按钮，用户只能点"重新检测"
				if (!this.canOpenSetting) return;

				this.busy = true;
				const mode = await bleManager.openPermissionSetting(this.report.jumpTarget);
				this.busy = false;

				// 授权框打开/设置页关闭都会回调，直接重测刷新结论
				if (mode === 'auto') return this.retest();
				// App 端跳到系统页无法感知返回：弹窗就留在原地，回来后直接点"重新检测"
				if (mode === 'manual') return;
				// 微信已拒绝过则不会再弹授权框，也无法再进设置页，只能引导走右上角菜单
				uni.showToast({
					title: '请在右上角"···"→ 设置里打开位置信息',
					icon: 'none',
					duration: 3000
				});
			},
			handleRetry() {
				if (this.busy) return;
				if (!this.guardTap('retry')) return;
				this.retest();
			},
			/** 重新检测：占位 → 快速判定 → 有"待确认"项再完整实测 */
			retest() {
				if (this.busy) return;
				return this.detect();
			},
			/**
			 * 打开弹窗并开始检测：弹窗先出现（三项挂"检测中"），检测随后补结论
			 * 页面上点蓝牙图标直接调这个，检测慢也不会挡住弹窗
			 */
			async detect() {
				this.openPending();

				const quick = await bleManager.checkPermissions({ quiet: true, fast: true }).catch(() => null);
				if (!quick) {
					// 检测本身出错：别把用户留在"检测中"关不掉的弹窗里
					this.busy = false;
					this.visible = false;
					return;
				}
				this.applyReport(quick);

				if (quick.unknown.length) {
					// 完整实测期间继续锁着按钮，别让用户重复点
					this.busy = true;
					const full = await bleManager.checkPermissions({ quiet: true }).catch(() => null);
					if (full) this.applyReport(full);
				}
				this.busy = false;
			}
		}
	};
</script>

<style scoped>
	.pm-mask {
		position: fixed;
		left: 0;
		top: 0;
		right: 0;
		bottom: 0;
		z-index: 9999;
		display: flex;
		align-items: center;
		justify-content: center;
		background: rgba(15, 23, 42, 0.45);
	}

	.pm-card {
		width: 640rpx;
		padding: 44rpx 40rpx 28rpx;
		border-radius: 32rpx;
		background: #ffffff;
		box-sizing: border-box;
		animation: pm-pop 0.22s ease-out;
	}

	@keyframes pm-pop {
		from {
			opacity: 0;
			transform: translateY(28rpx) scale(0.96);
		}

		to {
			opacity: 1;
			transform: translateY(0) scale(1);
		}
	}

	.pm-top {
		display: flex;
		align-items: flex-start;
	}

	.pm-top-main {
		flex: 1;
		padding-right: 16rpx;
	}

	.pm-title {
		display: block;
		font-size: 36rpx;
		font-weight: 600;
		line-height: 1.3;
		color: #111827;
	}

	.pm-desc {
		display: block;
		margin-top: 12rpx;
		font-size: 24rpx;
		line-height: 1.55;
		color: #8a94a6;
	}

	.pm-close {
		width: 44rpx;
		height: 44rpx;
		margin-top: -6rpx;
		display: flex;
		align-items: center;
		justify-content: center;
		font-size: 40rpx;
		line-height: 1;
		color: #c3c9d4;
	}

	.pm-list {
		margin-top: 32rpx;
	}

	.pm-item {
		display: flex;
		align-items: flex-start;
		padding: 24rpx;
		border-radius: 20rpx;
		background: #f7f9fc;
	}

	.pm-item + .pm-item {
		margin-top: 16rpx;
	}

	.pm-icon {
		width: 40rpx;
		height: 40rpx;
		flex-shrink: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		border-radius: 50%;
		font-size: 24rpx;
		font-weight: 700;
		line-height: 1;
	}

	.pm-icon--pass {
		color: #16a34a;
		background: #e7f8ee;
	}

	.pm-icon--fail {
		color: #ef4444;
		background: #fdecea;
	}

	.pm-icon--unknown {
		font-size: 22rpx;
		color: #f59e0b;
		background: #fff4e0;
	}

	.pm-icon--checking {
		font-size: 22rpx;
		color: #1677ff;
		background: #e8f1ff;
	}

	.pm-body {
		flex: 1;
		margin-left: 20rpx;
	}

	.pm-row {
		display: flex;
		align-items: baseline;
	}

	.pm-name {
		flex: 1;
		font-size: 27rpx;
		font-weight: 500;
		color: #1f2937;
	}

	.pm-state {
		font-size: 23rpx;
		font-weight: 600;
	}

	.pm-state--pass {
		color: #16a34a;
	}

	.pm-state--fail {
		color: #ef4444;
	}

	.pm-state--unknown {
		color: #f59e0b;
	}

	.pm-state--checking {
		color: #1677ff;
	}

	.pm-detail {
		display: block;
		margin-top: 8rpx;
		font-size: 22rpx;
		line-height: 1.6;
		color: #8a94a6;
	}

	.pm-tip {
		margin-top: 20rpx;
		padding: 18rpx 20rpx;
		border-radius: 14rpx;
		font-size: 22rpx;
		line-height: 1.6;
		color: #b45309;
		background: #fff8ed;
	}

	.pm-primary {
		margin-top: 36rpx;
		height: 88rpx;
		display: flex;
		align-items: center;
		justify-content: center;
		border-radius: 44rpx;
		font-size: 29rpx;
		font-weight: 600;
		color: #ffffff;
		background: linear-gradient(90deg, #1e40af 0%, #1677ff 100%);
	}

	.pm-primary--busy {
		opacity: 0.7;
	}

	.pm-retry {
		margin-top: 8rpx;
		height: 72rpx;
		display: flex;
		align-items: center;
		justify-content: center;
		font-size: 24rpx;
		color: #6b7280;
	}

	/* 锁死状态下"重新检测"顶为主按钮 */
	.pm-retry--primary {
		margin-top: 36rpx;
		height: 88rpx;
		border-radius: 44rpx;
		font-size: 29rpx;
		font-weight: 600;
		color: #ffffff;
		background: linear-gradient(90deg, #1e40af 0%, #1677ff 100%);
	}
</style>
