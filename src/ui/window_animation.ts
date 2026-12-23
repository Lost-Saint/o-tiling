import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { block_signal, unblock_signal } from '../utils/utils.js';

export type WindowAnimationStyle = 'default' | 'hyprland' | 'glide';

type EffectKind = 'map' | 'destroy' | 'minimize' | 'unminimize';

export class WindowAnimationManager {
    private _style: WindowAnimationStyle;
    private _duration: number;
    // Actors we're easing ourselves, so a forced 'kill-window-effects' (public
    // signal) can complete them via the public shellwm.completed_* calls
    // instead of relying on wm's private _mapping/_destroying bookkeeping.
    private _animating: Map<any, EffectKind> = new Map();
    private _signalIds: number[] = [];
    // GNOME Shell's own handlers, blocked while ours are connected.
    private _blockedIds: number[] = [];

    constructor(style: WindowAnimationStyle = 'default', duration: number = 300) {
        this._style = style;
        this._duration = duration;
    }

    enable(): void {
        if (this._style === 'default') return;

        const wm = Main.wm as any;
        const shellwm = wm._shellwm;

        // We only touch actors we're tracking, finishing them via the public
        // completed_* calls rather than depending on wm's private cleanup.
        this._signalIds.push(shellwm.connect('kill-window-effects', (_shellwm: any, actor: any) => {
            this._finishEffect(shellwm, actor);
        }));

        // GNOME Shell binds its handlers to these signals at startup, so
        // replacing the wm methods has no effect. Its handler is always the first.
        const handlers: Array<[EffectKind, string]> = [
            ['map', '_mapWindow'],
            ['destroy', '_destroyWindow'],
            ['minimize', '_minimizeWindow'],
            ['unminimize', '_unminimizeWindow'],
        ];
        for (const [kind, method] of handlers) {
            const id = (GObject as any).signal_handler_find(shellwm, { signalId: kind });
            block_signal(shellwm, id);
            this._blockedIds.push(id);

            this._signalIds.push(shellwm.connect(kind, (_shellwm: any, actor: any) => {
                // Dialogs keep the native effect, and so does the workspace-switch
                // gesture (GNOME 48: _workspaceAnimation.gestureActive).
                if (this._isNormalWindow(actor) && !wm._workspaceAnimation?.gestureActive) {
                    this._animate(shellwm, actor, kind);
                } else {
                    wm[method](shellwm, actor);
                }
            }));
        }
    }

    disable(): void {
        const shellwm = (Main.wm as any)._shellwm;

        for (const id of this._signalIds.splice(0)) shellwm.disconnect(id);
        for (const id of this._blockedIds.splice(0)) unblock_signal(shellwm, id);

        // The compositor waits for every effect to be completed
        for (const actor of [...this._animating.keys()]) this._finishEffect(shellwm, actor);
    }

    private _animate(shellwm: any, actor: any, kind: EffectKind): void {
        if (!this._shouldAnimate()) {
            shellwm[`completed_${kind}`](actor);
            return;
        }

        actor.set_pivot_point(0.5, 0.5);
        this._animating.set(actor, kind);
        const onStopped = () => this._finishEffect(shellwm, actor);

        if (kind === 'map' || kind === 'unminimize') {
            const { duration, mode, initProps } = this._getMapParams();
            Object.assign(actor, initProps);
            actor.show();
            actor.ease({ opacity: 255, scale_x: 1, scale_y: 1, translation_y: 0, duration, mode, onStopped });
        } else {
            const { duration, mode, targetProps } = this._getDestroyParams();
            actor.ease({ ...targetProps, duration, mode, onStopped });
        }
    }

    // Public completion contract for Meta.Plugin/Shell.WM effects: whichever
    // hook started the effect, tell the compositor via shellwm.completed_*
    // once, then stop tracking the actor.
    private _finishEffect(shellwm: any, actor: any): void {
        const kind = this._animating.get(actor);
        if (!kind) return;
        this._animating.delete(actor);
        actor.remove_all_transitions();

        if (kind !== 'destroy') {
            actor.opacity = 255;
            actor.set_scale(1, 1);
            actor.set_pivot_point(0, 0);
            actor.translation_x = 0;
            actor.translation_y = 0;
        }

        shellwm[`completed_${kind}`](actor);
    }

    // Public-API equivalent of wm's private _shouldAnimate: respect the
    // system animation toggle, and skip while the overview is showing.
    private _shouldAnimate(): boolean {
        return St.Settings.get().enable_animations && !Main.overview.visible;
    }

    private _isNormalWindow(actor: any): boolean {
        return actor.meta_window.get_window_type() === Meta.WindowType.NORMAL &&
            !actor.meta_window.is_attached_dialog();
    }

    setStyle(style: WindowAnimationStyle): void {
        this._style = style;
    }

    setDuration(duration: number): void {
        this._duration = duration;
    }

    get style(): WindowAnimationStyle {
        return this._style;
    }

    applyMove(actor: Clutter.Actor, x: number, y: number, width: number, height: number, commit: () => void, skipAnim: boolean = false): void {
        actor.remove_transition('translation-x');
        actor.remove_transition('translation-y');

        if (skipAnim || actor.width !== width || actor.height !== height) {
            commit();
            return;
        }

        // EASE_OUT_EXPO vs EASE_OUT_QUART were too close to tell apart at
        // typical move durations. hyprland now overshoots (matches its
        // bouncy map/destroy curve); glide stays a slower, non-overshooting float.
        const { mode, duration } = this._style === 'hyprland'
            ? { mode: Clutter.AnimationMode.EASE_OUT_BACK, duration: Math.round(this._duration * 0.9) }
            : this._style === 'glide'
                ? { mode: Clutter.AnimationMode.EASE_OUT_QUART, duration: Math.round(this._duration * 1.25) }
                : { mode: Clutter.AnimationMode.EASE_OUT_CUBIC, duration: this._duration };

        commit();
        actor.translation_x = actor.x - x;
        actor.translation_y = actor.y - y;
        (actor as any).ease({
            translation_x: 0,
            translation_y: 0,
            duration,
            mode,
        });
    }

    private _getMapParams() {
        if (this._style === 'glide') {
            return {
                duration: this._duration,
                mode: Clutter.AnimationMode.EASE_OUT_QUART,
                // Start slightly below final position and fully transparent.
                initProps: { opacity: 0, scale_x: 1, scale_y: 1, translation_y: 40 },
            };
        }

        // hyprland: start small and transparent, overshoot to 1.0 via EASE_OUT_BACK.
        return {
            duration: this._duration,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
            initProps: { opacity: 0, scale_x: 0.65, scale_y: 0.65, translation_y: 0 },
        };
    }

    private _getDestroyParams() {
        if (this._style === 'glide') {
            return {
                duration: Math.round(this._duration * 0.75),
                mode: Clutter.AnimationMode.EASE_IN_QUART,
                targetProps: { opacity: 0, translation_y: 40 },
            };
        }

        // hyprland: scale down and fade out quickly like Hyprland's close animation.
        return {
            duration: Math.round(this._duration * 0.75),
            mode: Clutter.AnimationMode.EASE_IN_EXPO,
            targetProps: { opacity: 0, scale_x: 0.7, scale_y: 0.7 },
        };
    }
}
